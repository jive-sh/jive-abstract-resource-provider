import { BunFileSystem } from "@effect/platform-bun";
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { Effect, Option, Record, pipe } from "effect";
import { encodeTemplate, renderTemplate, type TemplateFile } from "jive-abstract-abstraction";
import {
  AUDIT_BASE_ENV,
  AUDIT_FULL_ENV,
  CI_STEP_TIMINGS_ENV,
  CI_TELEMETRY_ACTIVE_ENV,
  CI_TELEMETRY_DISABLED_ENV,
  DELEGATED_AUDIT_ENV,
  PACKAGE_SCHEMA_FILE,
  currentEnvironment,
  writePackageSchema,
} from "jive-abstract-library";
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import packageJson from "../../../package.json";
import samplePackageJson from "../../template/package.json";
import { BUILT_BASE_DIR, BUILT_ENTRY_PATH, BUILT_MANIFEST_PATH, inspectBuiltProvider, writeResourceProviderManifest } from "./inspect-provider";
import { genPackageJsonSchema } from "./manifest";

/** A provider `jive create resource provider` writes, audited by the real jive-abstract-library: what this package gives every provider. */

const packageRoot = resolve(import.meta.dir, "..", "..", "..");
/** Outside this repository, whose .gitignore and node_modules folder would hide a package in it from the linter. */
const scratch = realpathSync(mkdtempSync(join(tmpdir(), "created-provider-")));
/** Long, since the sample is formatted with a short name in its place: a line the name makes too long fails the format check. */
const KIND = "industrial-gizmo-assembly-line";
const packageName = `jive-resource-provider-${KIND}`;
const provider = join(scratch, packageName);

// Each audit type-checks, tests and lints, which takes up to a minute on a busy machine.
setDefaultTimeout(300_000);

const ISOLATED_CI_ENV_VARS = new Set([
  "CI",
  "GITHUB_ACTIONS",
  "GITHUB_TOKEN",
  "ACTIONS_ID_TOKEN_REQUEST_URL",
  "ACTIONS_ID_TOKEN_REQUEST_TOKEN",
  CI_STEP_TIMINGS_ENV,
  CI_TELEMETRY_ACTIVE_ENV,
  DELEGATED_AUDIT_ENV,
  AUDIT_FULL_ENV,
  AUDIT_BASE_ENV,
]);

/** In a pipeline, an audit would look up this repository's runs to choose the tests of the package it is in. */
const env = {
  ...Record.filter(currentEnvironment(), (_, name) => !ISOLATED_CI_ENV_VARS.has(name)),
  [CI_TELEMETRY_DISABLED_ENV]: "1",
};

async function run(command: ReadonlyArray<string>) {
  const child = Bun.spawn([...command], { cwd: provider, env, stdout: "pipe", stderr: "pipe" });
  const [exitCode, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  return { exitCode, output: stdout + stderr };
}

async function readFiles(directory: string): Promise<ReadonlyArray<TemplateFile>> {
  const paths = await Array.fromAsync(new Bun.Glob("**/*").scan({ cwd: directory, dot: true }));
  const own = paths.filter((path) => !path.split("/").includes("node_modules"));
  return Promise.all(own.map(async (path) => ({ path, contents: await Bun.file(join(directory, path)).text() })));
}

/** Leaves what the build hook does in dist/base, without the npm install that jive-abstract-library's build ends in. */
async function build() {
  const { success, logs } = await Bun.build({
    entrypoints: [join(provider, "src/index.ts")],
    target: "bun",
    outdir: resolve(provider, BUILT_ENTRY_PATH, ".."),
  });
  if (!success) throw new Error(logs.join("\n"));
  await Bun.write(join(provider, BUILT_MANIFEST_PATH), JSON.stringify({ name: packageName, version: samplePackageJson.version }));
  const previousCwd = process.cwd();
  process.chdir(provider);
  try {
    await Effect.runPromise(
      pipe(
        inspectBuiltProvider({ rootDir: provider, packageName, maybeConfiguredKind: Option.none() }),
        Effect.flatMap((manifest) => writeResourceProviderManifest({ rootDir: provider, manifest })),
        Effect.andThen(writePackageSchema({ rootDir: provider, schema: genPackageJsonSchema })),
        Effect.provide(BunFileSystem.layer),
      ),
    );
  } finally {
    process.chdir(previousCwd);
  }
}

beforeAll(async () => {
  const { files } = encodeTemplate({ files: await readFiles(join(packageRoot, "src/template")), replacements: packageJson.jive.abstract.replacements });
  const created = await Effect.runPromise(renderTemplate({ files, inputs: { kind: KIND } }));
  await Promise.all(created.map(({ path, contents }) => Bun.write(join(provider, path), contents)));
  // As an install would leave it, with this checkout standing in for the installed abstract.
  const installed = join(packageRoot, "node_modules");
  mkdirSync(join(provider, "node_modules"));
  for (const name of readdirSync(installed).filter((each) => each !== packageJson.name))
    symlinkSync(join(installed, name), join(provider, "node_modules", name));
  symlinkSync(packageRoot, join(provider, "node_modules", packageJson.name));
  expect(await run(["git", "init", "--quiet", "."])).toEqual({ exitCode: 0, output: "" });
  await build();
});
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const audit = () => run(["bun", join(packageRoot, "src/entrypoints/jive-resource-provider.ts"), "cicd", "audit"]);

test("the sample provider depends on this version of this package", () => {
  expect(samplePackageJson.dependencies["jive-abstract-resource-provider"]).toBe(packageJson.version);
});

describe("the audit of a new provider", () => {
  test("passes it as created: type check with this package's tsconfig.json, tests, lint, format and contract", async () => {
    const { exitCode, output } = await audit();
    expect({ exitCode, output: exitCode === 0 ? "" : output }).toEqual({ exitCode: 0, output: "" });
    expect(output).toContain("--noEmit -p tsconfig.json");
    expect(output).toMatch(/\n \d+ pass\n 0 fail\n/);
    expect(output).toContain(`Validated resource provider "${KIND}" (export "resourceProvider", 1 resource type(s))`);
    expect(output).not.toContain("The type check doesn't read");
  });

  test.each([
    {
      name: "a null",
      contents: "/** The banner. */\nexport const banner = null;\n",
      finding: "null is banned",
      place: "src/banner.ts:2:23",
      check: "bun lint",
    },
    {
      name: "an Option without maybe in its name",
      contents: 'import { Option } from "effect";\n\nexport const banner = Option.some("Hello");\n',
      finding: "This holds an Option: start its name with maybe, as in maybeBanner.",
      place: "src/banner.ts:3:14",
      check: "type-aware rules",
    },
    { name: "an unformatted file", contents: "export const banner   = 'Hello'\n", finding: "src/banner.ts", place: "aren't formatted", check: "bun fmt" },
    {
      name: "a part its id doesn't have",
      contents: 'import { itemId } from "./index";\n\nexport const maybeBanner = itemId.fromParts({ account: "acme", title: "x" });\n',
      finding: "error TS2353",
      place: "src/banner.ts(3,64)",
      check: "tsc",
    },
  ])("fails on $name, naming where it is", async ({ contents, finding, place, check }) => {
    const path = join(provider, "src/banner.ts");
    await Bun.write(path, contents);
    const { exitCode, output } = await audit();
    rmSync(path);
    expect(exitCode).toBe(1);
    expect(output).toContain(finding);
    expect(output).toContain(place);
    expect(output.split("\n").filter((line) => line.startsWith("✗") && !line.startsWith("✗ jive-library"))).toEqual([expect.stringContaining(`✗ ${check}`)]);
  });

  test("fails when what was built is not what the source says any more", async () => {
    const manifest = join(provider, BUILT_BASE_DIR, "package.json");
    const built = await Bun.file(manifest).text();
    await Bun.write(manifest, built.replace('"module": "items"', '"module": "things"'));
    const { exitCode, output } = await audit();
    await Bun.write(manifest, built);
    expect(exitCode).toBe(1);
    expect(output).toContain("does not match the built provider");
  });

  test("fails when package.schema.json is missing", async () => {
    const schemaPath = join(provider, PACKAGE_SCHEMA_FILE);
    const saved = await Bun.file(schemaPath).text();
    rmSync(schemaPath);
    const { exitCode, output } = await audit();
    await Bun.write(schemaPath, saved);
    expect(exitCode).toBe(1);
    expect(output).toContain("package.schema.json is missing");
  });
});
