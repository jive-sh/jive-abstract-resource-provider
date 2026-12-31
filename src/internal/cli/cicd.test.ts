import { afterAll, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { Formatter, Option, Record, Schema } from "effect";
import { BuildPlan, CI_TELEMETRY_DISABLED_ENV, currentEnvironment, DeployPlan, UnifiedDeployPlan } from "jive-abstract-library";
import { chmodSync, cpSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import samplePackageJson from "../../template/package.json";

/**
 * The hooks as a pipeline step runs them: this package's CLI, bundled into an installed copy of this package and run as a
 * process of its own on the sample provider. A script stands in for the `jive-library` of the jive-abstract-library installed
 * beside it: it prints its arguments, builds what the real one would, and exits with the code STAND_IN_EXIT_CODE holds.
 */

const packageRoot = resolve(import.meta.dir, "..", "..", "..");
const sourceCli = join(packageRoot, "src/entrypoints/jive-resource-provider.ts");
/** Outside this repository, so that no node_modules above it holds a jive-abstract-library. */
const scratch = realpathSync(mkdtempSync(join(tmpdir(), "resource-provider-cicd-")));
const INSTALLED_CLI = "node_modules/jive-abstract-resource-provider/dist/jive-resource-provider.js";
const withLibrary = join(scratch, "with-library", INSTALLED_CLI);
const withoutLibrary = join(scratch, "without-library", INSTALLED_CLI);
/** Another jive-library, on PATH, as a provider that installs another version of the library has. */
const onPath = join(scratch, "on-path");
/** What the build leaves in dist/base/dist: the sample provider, and one that breaks its contract. */
const entries = { sample: join(scratch, "entries", "sample", "index.js"), broken: join(scratch, "entries", "broken.js") };
const provider = join(scratch, "provider");
const builtManifest = join(provider, "dist/base/package.json");

/** What jive-abstract-library's build writes, with a field of its own under `jive`. */
const BUILT = { name: samplePackageJson.name, version: "0.1.0-local", files: ["dist", "src"], jive: { kept: [1, "two"] } };

// Each hook starts Bun, which takes seconds on a busy machine.
setDefaultTimeout(60_000);

async function writeScript(path: string, text: string) {
  await Bun.write(path, `#!/bin/sh\n${text}`);
  chmodSync(path, 0o755);
}

async function bundle(input: { readonly entrypoint: string; readonly outdir: string }) {
  const { success, logs } = await Bun.build({ entrypoints: [join(packageRoot, input.entrypoint)], target: "bun", outdir: input.outdir });
  if (!success) throw new Error(logs.join("\n"));
}

beforeAll(async () => {
  for (const cli of [withLibrary, withoutLibrary]) await bundle({ entrypoint: "src/entrypoints/jive-resource-provider.ts", outdir: resolve(cli, "..") });
  await bundle({ entrypoint: "src/template/src/index.ts", outdir: resolve(entries.sample, "..") });
  await Bun.write(entries.broken, 'export const other = { kind: "other", resourceTypes: {} };\n');
  const library = join(scratch, "with-library", "node_modules", "jive-abstract-library");
  await Bun.write(join(library, "package.json"), "{}");
  await Bun.write(join(library, "built.json"), JSON.stringify(BUILT));
  await writeScript(
    join(library, "bin", "jive-library"),
    `echo "jive-library $*"
if [ -n "$JIVE_AUDIT_FULL" ]; then echo "JIVE_AUDIT_FULL=$JIVE_AUDIT_FULL" >&2; fi
if [ "$2" = build ]; then mkdir -p dist/base/dist && cp "$STAND_IN_ENTRY" dist/base/dist/index.js && cp ${join(library, "built.json")} dist/base/package.json && echo '{"$schema":"http://json-schema.org/draft-07/schema#","libraryOnly":true}' > package.schema.json; fi
exit "$STAND_IN_EXIT_CODE"
`,
  );
  await writeScript(join(onPath, "jive-library"), 'echo "the jive-library on PATH"\n');
});
beforeEach(() => {
  rmSync(provider, { recursive: true, force: true });
  for (const path of ["package.json", "README.md", "tsconfig.json"]) cpSync(join(packageRoot, "src/template", path), join(provider, path));
});
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const DEFAULTS = { cli: withLibrary, libraryExitCode: 0, entry: entries.sample };

async function run(command: ReadonlyArray<string>, { cli, libraryExitCode, entry }: typeof DEFAULTS) {
  const child = Bun.spawn([process.execPath, cli, ...command], {
    cwd: provider,
    env: { PATH: `${onPath}:/usr/local/bin:/usr/bin:/bin`, HOME: scratch, STAND_IN_EXIT_CODE: String(libraryExitCode), STAND_IN_ENTRY: entry },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [exitCode, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  return { exitCode, stdout, stderr };
}

const readBuilt = () => readFileSync(builtManifest, "utf8");

describe("a hook jive-abstract-library runs", () => {
  test.each(["build-plan", "get-config", "deploy-plan", "upload-artifacts"])(
    "%s is that of the library this package depends on, not of one on PATH, with stdout holding only what it prints",
    async (hook) => {
      const { exitCode, stdout } = await run(["cicd", hook], DEFAULTS);
      expect({ exitCode, stdout }).toEqual({ exitCode: 0, stdout: `jive-library cicd ${hook}\n` });
    },
  );

  test("fails, naming the exit code, when jive-library fails", async () => {
    const { exitCode, stderr } = await run(["cicd", "deploy-plan"], { ...DEFAULTS, libraryExitCode: 3 });
    expect(exitCode).toBe(1);
    expect(stderr).toEndWith("✗ jive-library cicd deploy-plan exited 3\n");
  });

  test("fails, saying what is missing, when jive-abstract-library is not installed, whatever PATH holds", async () => {
    const { exitCode, stdout, stderr } = await run(["cicd", "deploy-plan"], { ...DEFAULTS, cli: withoutLibrary });
    expect({ exitCode, stdout }).toEqual({ exitCode: 1, stdout: "" });
    expect(stderr).toStartWith("✗ jive-abstract-library is not installed for ");
  });

  test.each(["build-plan", "get-config", "build", "audit", "deploy-plan"])(
    "%s runs nothing for a package.json that is no resource provider's",
    async (hook) => {
      await Bun.write(join(provider, "package.json"), JSON.stringify({ ...samplePackageJson, name: "example-provider" }));
      const { exitCode, stdout, stderr } = await run(["cicd", hook], DEFAULTS);
      expect({ exitCode, stdout }).toEqual({ exitCode: 1, stdout: "" });
      expect(stderr).toContain('resource provider package "example-provider" must be named "jive-resource-provider-<kind>"');
    },
  );
});

describe("build", () => {
  test("runs jive-abstract-library's, then adds jive.resourceProvider to what it built and writes package.schema.json", async () => {
    const { exitCode, stdout, stderr } = await run(["cicd", "build"], DEFAULTS);
    expect({ exitCode, stdout }).toEqual({ exitCode: 0, stdout: "jive-library cicd build\n" });
    expect(stderr).toContain('Wrote jive.resourceProvider for "example-provider" (export "resourceProvider", 1 resource type(s)) into dist/base/package.json');
    const built: unknown = JSON.parse(readBuilt());
    expect(built).toMatchObject({
      ...BUILT,
      jive: { ...BUILT.jive, resourceProvider: { kind: "example-provider", resourceTypes: [{ name: "item", idParts: ["account", "name"], operations: [] }] } },
    });
    expect(readBuilt()).toBe(`${Formatter.formatJson(built, { space: 2 })}\n`);
    const schemaText = readFileSync(join(provider, "package.schema.json"), "utf8");
    expect(schemaText).toStartWith('{\n  "$schema": "http://json-schema.org/draft-07/schema#",\n');
    const parsedSchema = Schema.decodeUnknownSync(
      Schema.fromJsonString(
        Schema.Struct({
          $schema: Schema.String,
          additionalProperties: Schema.Boolean,
          properties: Schema.Record(Schema.String, Schema.Unknown),
        }),
      ),
    )(schemaText);
    expect(parsedSchema.$schema).toBe("http://json-schema.org/draft-07/schema#");
    expect(parsedSchema.additionalProperties).toBe(true);
    expect(Record.get(parsedSchema.properties, "files")).toEqual(Option.some(false));
    expect(Record.get(parsedSchema.properties, "exports")).toEqual(Option.some(false));
    expect(Record.get(parsedSchema.properties, "repository")).toEqual(Option.some(false));
    expect(schemaText).toContain('"provider"');
  });

  test("removes what was built when the provider breaks its contract, so that nothing can publish it", async () => {
    const { exitCode, stderr } = await run(["cicd", "build"], { ...DEFAULTS, entry: entries.broken });
    expect(exitCode).toBe(1);
    expect(stderr).toContain('provider.kind is "other", but package "jive-resource-provider-example-provider" requires kind "example-provider"');
    expect(existsSync(join(provider, "dist/base"))).toBe(false);
  });

  test("validates nothing when jive-abstract-library's fails", async () => {
    const { exitCode, stderr } = await run(["cicd", "build"], { ...DEFAULTS, entry: entries.broken, libraryExitCode: 2 });
    expect(exitCode).toBe(1);
    expect(stderr).toEndWith("✗ jive-library cicd build exited 2\n");
  });

  test("runs nothing when jive.library.copy names a file that isn't there", async () => {
    rmSync(join(provider, "README.md"));
    const { exitCode, stdout, stderr } = await run(["cicd", "build"], DEFAULTS);
    expect({ exitCode, stdout }).toEqual({ exitCode: 1, stdout: "" });
    expect(stderr).toContain('"README.md" does not exist in the package');
  });
});

describe("audit", () => {
  beforeEach(async () => {
    expect((await run(["cicd", "build"], DEFAULTS)).exitCode).toBe(0);
  });

  test("runs jive-abstract-library's, then checks the built contract", async () => {
    const { exitCode, stdout, stderr } = await run(["cicd", "audit"], DEFAULTS);
    expect({ exitCode, stdout }).toEqual({ exitCode: 0, stdout: "jive-library cicd audit\n" });
    expect(stderr).toContain('Validated resource provider "example-provider" (export "resourceProvider", 1 resource type(s))');
  });

  test("fails when jive-abstract-library's does", async () => {
    const { exitCode, stderr } = await run(["cicd", "audit"], { ...DEFAULTS, libraryExitCode: 1 });
    expect(exitCode).toBe(1);
    expect(stderr).toEndWith("✗ jive-library cicd audit exited 1\n");
  });

  test.each([
    { name: "cicd audit", command: ["cicd", "audit"] },
    { name: "validate", command: ["validate"] },
  ])("$name fails when dist/base/package.json says something else than the built provider", async ({ command }) => {
    await Bun.write(builtManifest, readBuilt().replace('"label": "Items"', '"label": "Things"'));
    const { exitCode, stderr } = await run(command, DEFAULTS);
    expect(exitCode).toBe(1);
    expect(stderr).toContain("dist/base/package.json's jive.resourceProvider does not match the built provider in dist/base/dist/index.js");
  });

  test("fails when package.schema.json is missing", async () => {
    rmSync(join(provider, "package.schema.json"));
    const { exitCode, stdout, stderr } = await run(["cicd", "audit"], DEFAULTS);
    expect({ exitCode, stdout }).toEqual({ exitCode: 1, stdout: "" });
    expect(stderr).toContain("package.schema.json is missing");
    expect(stderr).toContain("Run `bun run jive:cicd:build` or `bun run dev`");
  });

  test("fails when package.schema.json is out of date", async () => {
    writeFileSync(join(provider, "package.schema.json"), '{"$schema":"http://json-schema.org/draft-07/schema#"}\n');
    const { exitCode, stdout, stderr } = await run(["cicd", "audit"], DEFAULTS);
    expect({ exitCode, stdout }).toEqual({ exitCode: 1, stdout: "" });
    expect(stderr).toContain("package.schema.json is out of date");
    expect(stderr).toContain("bun run jive:cicd:build");
  });

  test("fails when package.json omits $schema or sets it to another path", async () => {
    await Bun.write(join(provider, "package.json"), JSON.stringify({ ...samplePackageJson, $schema: "./other.schema.json" }));
    const wrongRef = await run(["cicd", "audit"], DEFAULTS);
    expect({ exitCode: wrongRef.exitCode, stdout: wrongRef.stdout }).toEqual({ exitCode: 1, stdout: "" });
    expect(wrongRef.stderr).toContain('package.json must declare "$schema": "./package.schema.json"');

    const manifestObj = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Unknown))(samplePackageJson);
    await Bun.write(join(provider, "package.json"), JSON.stringify(Record.remove(manifestObj, "$schema")));
    const missingRef = await run(["cicd", "audit"], DEFAULTS);
    expect({ exitCode: missingRef.exitCode, stdout: missingRef.stdout }).toEqual({ exitCode: 1, stdout: "" });
    expect(missingRef.stderr).toContain("package.json does not match the abstract's schema:");
    expect(missingRef.stderr).toContain("$schema");
  });

  test("forwards --all as JIVE_AUDIT_FULL=1 to the delegated jive-library audit hook", async () => {
    const { exitCode, stdout, stderr } = await run(["cicd", "audit", "--all"], DEFAULTS);
    expect({ exitCode, stdout }).toEqual({ exitCode: 0, stdout: "jive-library cicd audit\n" });
    expect(stderr).toContain("JIVE_AUDIT_FULL=1");
  });

  test("skips validate-provider phase when only README.md changed against origin/main, and runs it on --all or src/ edits", async () => {
    const git = (args: ReadonlyArray<string>) => {
      const command = ["git", "-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args];
      const result = Bun.spawnSync(command, { cwd: provider });
      if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr.toString()}`);
    };
    for (const path of [".gitignore", "src/index.ts"]) cpSync(join(packageRoot, "src/template", path), join(provider, path));
    const tsconfig = { compilerOptions: { module: "preserve", moduleResolution: "bundler", noEmit: true, strict: true }, include: ["src"] };
    writeFileSync(join(provider, "tsconfig.json"), `${JSON.stringify(tsconfig)}\n`);
    expect((await run(["cicd", "build"], DEFAULTS)).exitCode).toBe(0);
    git(["init", "--quiet", "-b", "main"]);
    git(["add", "."]);
    git(["commit", "--quiet", "-m", "initial"]);
    git(["update-ref", "refs/remotes/origin/main", "HEAD"]);

    writeFileSync(join(provider, "README.md"), `${readFileSync(join(provider, "README.md"), "utf8")}\n`);
    const skipped = await run(["cicd", "audit"], DEFAULTS);
    expect({ exitCode: skipped.exitCode, stdout: skipped.stdout }).toEqual({ exitCode: 0, stdout: "jive-library cicd audit\n" });
    expect(skipped.stderr).toContain('Skipping audit phase "validate-provider": no matching affected files');
    expect(skipped.stderr).not.toContain("Validated resource provider");

    const forced = await run(["cicd", "audit", "--all"], DEFAULTS);
    expect({ exitCode: forced.exitCode, stdout: forced.stdout }).toEqual({ exitCode: 0, stdout: "jive-library cicd audit\n" });
    expect(forced.stderr).toContain('Validated resource provider "example-provider"');
    expect(forced.stderr).toContain("JIVE_AUDIT_FULL=1");

    writeFileSync(join(provider, "src/index.ts"), `${readFileSync(join(provider, "src/index.ts"), "utf8")}// touched\n`);
    const scoped = await run(["cicd", "audit"], DEFAULTS);
    expect({ exitCode: scoped.exitCode, stdout: scoped.stdout }).toEqual({ exitCode: 0, stdout: "jive-library cicd audit\n" });
    expect(scoped.stderr).toContain('Validated resource provider "example-provider"');
  });
});

describe("deploy", () => {
  test("publishes a build that has jive.resourceProvider", async () => {
    expect((await run(["cicd", "build"], DEFAULTS)).exitCode).toBe(0);
    const { exitCode, stdout } = await run(["cicd", "deploy"], DEFAULTS);
    expect({ exitCode, stdout }).toEqual({ exitCode: 0, stdout: "jive-library cicd deploy\n" });
  });

  test.each([
    { name: "no build", contents: [], problem: "dist/base/package.json is missing: run `bun run jive:cicd:build` first" },
    { name: "a build that is not JSON", contents: ["{"], problem: "dist/base/package.json is not valid JSON: " },
    { name: "a build that is no object", contents: ["[]"], problem: "dist/base/package.json must contain a JSON object" },
    { name: "a build without jive.resourceProvider", contents: [JSON.stringify(BUILT)], problem: "dist/base/package.json is missing jive.resourceProvider" },
    {
      name: "a build whose jive.resourceProvider is malformed",
      contents: [JSON.stringify({ jive: { resourceProvider: { kind: "example-provider", exportName: "class", resourceTypes: [] } } })],
      problem: 'dist/base/package.json has an invalid jive.resourceProvider block:\n"class" is a reserved JavaScript keyword',
    },
  ])("publishes nothing given $name", async ({ contents, problem }) => {
    for (const text of contents) await Bun.write(builtManifest, text);
    const { exitCode, stdout, stderr } = await run(["cicd", "deploy"], DEFAULTS);
    expect({ exitCode, stdout }).toEqual({ exitCode: 1, stdout: "" });
    expect(stderr).toContain(problem);
  });
});

test("dev writes package.schema.json matching cicd build byte-for-byte, and says what it watches", async () => {
  expect((await run(["cicd", "build"], DEFAULTS)).exitCode).toBe(0);
  const schema = join(provider, "package.schema.json");
  const builtSchema = readFileSync(schema, "utf8");
  rmSync(schema);
  const dev = Bun.spawn([process.execPath, withLibrary, "dev"], {
    cwd: provider,
    env: { PATH: "/usr/bin:/bin", HOME: scratch },
    stdout: "ignore",
    stderr: "pipe",
  });
  try {
    while (!existsSync(schema)) await Bun.sleep(50);
  } finally {
    dev.kill();
    await dev.exited;
  }
  expect(readFileSync(schema, "utf8")).toBe(builtSchema);
  expect(await new Response(dev.stderr).text()).toContain(`Watching ${provider} (src, package.json)`);
  expect((await run(["cicd", "audit"], DEFAULTS)).exitCode).toBe(0);
});

describe("plan-mode hooks and legacy fallbacks against the real jive-abstract-library", () => {
  const decodeBuildPlan = Schema.decodeUnknownSync(Schema.fromJsonString(BuildPlan), { onExcessProperty: "error" });
  const decodeUnifiedDeployPlan = Schema.decodeUnknownSync(Schema.fromJsonString(UnifiedDeployPlan), { onExcessProperty: "error" });
  const decodeLegacyDeployPlan = Schema.decodeUnknownSync(Schema.fromJsonString(DeployPlan), { onExcessProperty: "error" });

  const STRIPPED_ENV = new Set([
    "JIVE_DEPLOY_ENVIRONMENT",
    "JIVE_PIPELINE_CONTEXT",
    "JIVE_BUILD_TARGET",
    "JIVE_DELEGATED_AUDIT",
    "JIVE_AUDIT_FULL",
    "JIVE_AUDIT_BASE",
  ]);

  async function runSourceHook(hook: string, extraEnv: Record<string, string>) {
    const baseEnv = Record.filter(currentEnvironment(), (_, name) => !STRIPPED_ENV.has(name));
    const child = Bun.spawn([process.execPath, sourceCli, "cicd", hook], {
      cwd: provider,
      env: { ...baseEnv, [CI_TELEMETRY_DISABLED_ENV]: "1", ...extraEnv },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [exitCode, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    return { exitCode, stdout, stderr };
  }

  test.each([
    {
      name: "COMMIT",
      context: JSON.stringify({
        provider: "Github",
        repository: { owner: "jive-sh", name: "jive-resource-provider-example-provider" },
        sourceBranch: "verify/build-plan-aot",
        sourceCommitSha: "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678",
        event: { type: "COMMIT" },
      }),
    },
    {
      name: "PULL_REQUEST",
      context: JSON.stringify({
        provider: "Github",
        repository: { owner: "jive-sh", name: "jive-resource-provider-example-provider" },
        sourceBranch: "feature/test",
        sourceCommitSha: "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678",
        event: { type: "PULL_REQUEST", id: "42", destinationBranch: "main" },
      }),
    },
  ])("build-plan prints a valid base BuildPlan on $name", async ({ context }) => {
    const { exitCode, stdout, stderr } = await runSourceHook("build-plan", { JIVE_PIPELINE_CONTEXT: context });
    expect({ exitCode, stderr: exitCode === 0 ? "" : stderr }).toEqual({ exitCode: 0, stderr: "" });
    const plan = decodeBuildPlan(stdout);
    expect(plan).toEqual({
      tasks: [{ id: "base", runsOn: "ubuntu-latest", requiredSecrets: [] }],
      ordering: "parallel",
    });
  });

  test("deploy-plan prints a valid empty UnifiedDeployPlan on a non-main branch", async () => {
    const context = JSON.stringify({
      provider: "Github",
      repository: { owner: "jive-sh", name: "jive-resource-provider-example-provider" },
      sourceBranch: "verify/build-plan-aot",
      sourceCommitSha: "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678",
      event: { type: "COMMIT" },
    });
    const { exitCode, stdout, stderr } = await runSourceHook("deploy-plan", { JIVE_PIPELINE_CONTEXT: context });
    expect({ exitCode, stderr: exitCode === 0 ? "" : stderr }).toEqual({ exitCode: 0, stderr: "" });
    expect(decodeUnifiedDeployPlan(stdout)).toEqual({ tasks: [], ordering: "sequential" });
  });

  test("deploy-plan prints a valid empty UnifiedDeployPlan on main for a private package", async () => {
    await Bun.write(builtManifest, JSON.stringify({ ...BUILT, private: true }));
    const context = JSON.stringify({
      provider: "Github",
      repository: { owner: "jive-sh", name: "jive-resource-provider-example-provider" },
      sourceBranch: "main",
      sourceCommitSha: "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678",
      event: { type: "COMMIT" },
    });
    const { exitCode, stdout, stderr } = await runSourceHook("deploy-plan", { JIVE_PIPELINE_CONTEXT: context });
    expect({ exitCode, stderr: exitCode === 0 ? "" : stderr }).toEqual({ exitCode: 0, stderr: "" });
    expect(decodeUnifiedDeployPlan(stdout)).toEqual({ tasks: [], ordering: "sequential" });
  });

  test("deploy-plan falls back to legacy per-environment DeployPlan when JIVE_DEPLOY_ENVIRONMENT is set", async () => {
    await Bun.write(builtManifest, JSON.stringify({ ...BUILT, private: true }));
    const context = JSON.stringify({
      provider: "Github",
      repository: { owner: "jive-sh", name: "jive-resource-provider-example-provider" },
      sourceBranch: "main",
      sourceCommitSha: "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678",
      event: { type: "COMMIT" },
    });
    const { exitCode, stdout, stderr } = await runSourceHook("deploy-plan", {
      JIVE_PIPELINE_CONTEXT: context,
      JIVE_DEPLOY_ENVIRONMENT: "latest",
    });
    expect({ exitCode, stderr: exitCode === 0 ? "" : stderr }).toEqual({ exitCode: 0, stderr: "" });
    expect(decodeLegacyDeployPlan(stdout)).toEqual({ deploy: false });
  });

  test("get-config transitional fallback validates and prints a legacy manifest's jive config", async () => {
    const { "jive:cicd:build:plan": _buildPlan, ...otherScripts } = samplePackageJson.scripts;
    const legacyCicd = {
      deploy: { verb: "Publish Tag", branches: { main: ["latest"] }, previews: false, sequentially: true },
      runsOnPullRequests: true,
      runsOn: "ubuntu-latest",
      requiredSecrets: ["NPM_TOKEN"],
    };
    await Bun.write(
      join(provider, "package.json"),
      JSON.stringify({
        ...samplePackageJson,
        scripts: { "jive:cicd:get-config": "jive-resource-provider cicd get-config", ...otherScripts },
        jive: { ...samplePackageJson.jive, cicd: legacyCicd },
      }),
    );
    const { exitCode, stdout, stderr } = await runSourceHook("get-config", {});
    expect({ exitCode, stderr: exitCode === 0 ? "" : stderr }).toEqual({ exitCode: 0, stderr: "" });
    expect(JSON.parse(stdout)).toEqual({
      cicd: legacyCicd,
      library: samplePackageJson.jive.library,
    });
  });
});
