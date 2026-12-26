import { Effect, FileSystem, Layer, Option, Schema, pipe, type Context } from "effect";
import { BunFileSystem } from "@effect/platform-bun";
import {
  loadPackageJson,
  makeCicdCommandFactory,
  OSPlatform,
  OSPlatformImpl,
  packageRootDir,
  resolveCopyEntries,
} from "jive-abstract-library";
import { resolve } from "node:path";
import {
  BUILT_BASE_DIR,
  inspectBuiltProvider,
  readPublishedResourceProviderManifest,
  verifyBuiltManifestMatches,
  writeResourceProviderManifest,
} from "./inspect-provider";
import { genPackageJsonSchema, ResourceProviderPackageJsonSchema } from "./manifest";

/**
 * The six CI/CD hooks of `jive-abstract-resource-provider`, reusing `jive-abstract-library`'s CLI and exports:
 * - `get-config`, `deploy-plan`, `upload-artifacts`, and `deploy` delegate to `jive-library` after validating the
 *   resource-provider manifest.
 * - `build` runs `jive-library cicd build`, validates the built provider contract, writes `jive.resourceProvider`
 *   into `dist/base/package.json`, and refreshes `package.schema.json`.
 * - `audit` validates the source manifest, runs TypeScript typecheck and unit tests, and re-validates both the built
 *   provider contract and `dist/base/package.json`'s `jive.resourceProvider` metadata.
 */

const LIBRARY_CLI = "jive-library";
const PACKAGE_SCHEMA_FILE = "package.schema.json";
const TEST_DIRECTORIES = ["src", "test"] as const;
const TEST_FILE_SUFFIX = ".test.ts";

const hookLayer = pipe(OSPlatformImpl.Layer, Layer.provideMerge(BunFileSystem.layer));
const { makeCicdCommand } = makeCicdCommandFactory(hookLayer);

type HookDeps = Context.Service.Identifier<typeof OSPlatform> | FileSystem.FileSystem;

const fsOp = <A>(effect: Effect.Effect<A, { readonly message: string }>): Effect.Effect<A, string> =>
  Effect.mapError(effect, (error) => error.message);

/** Runs one of `jive-abstract-library`'s hooks with inherited stdio, keeping `get-config` and `deploy-plan` stdout clean. */
function* runLibraryHook(hook: string): Effect.fn.Return<void, string, Context.Service.Identifier<typeof OSPlatform>> {
  const osPlatform = yield* OSPlatform;
  const maybeCli = yield* osPlatform.findExecutable(LIBRARY_CLI);
  if (Option.isNone(maybeCli)) {
    return yield* Effect.fail(
      `${LIBRARY_CLI} is not on PATH: jive-abstract-resource-provider delegates library hooks to jive-abstract-library;`
      + ` run the hook via \`bun run jive:cicd:<hook>\`, which puts node_modules/.bin on PATH`,
    );
  }
  yield* Effect.logInfo(`Running jive-abstract-library's ${hook} hook: ${maybeCli.value} cicd ${hook}`);
  const { exitCode } = yield* osPlatform.spawnProcess({
    command: maybeCli.value,
    args: ["cicd", hook],
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  });
  if (exitCode !== 0) {
    return yield* Effect.fail(`${LIBRARY_CLI} cicd ${hook} exited with code ${exitCode}`);
  }
}

function* loadManifest() {
  return yield* loadPackageJson(ResourceProviderPackageJsonSchema);
}

/** Writes the resource-provider JSON Schema to `package.schema.json` for editor validation. */
function* writePackageSchema(rootDir: string): Effect.fn.Return<void, string, FileSystem.FileSystem> {
  const fs = yield* FileSystem.FileSystem;
  const schema = yield* genPackageJsonSchema;
  const document = Schema.toJsonSchemaDocument(schema);
  const schemaPath = resolve(rootDir, PACKAGE_SCHEMA_FILE);
  yield* fsOp(fs.writeFileString(schemaPath, `${JSON.stringify(document, null, 2)}\n`));
}

/** Checks whether any `*.test.ts` file exists under a directory. */
function hasTestsIn(dir: string): Effect.Effect<boolean, string, FileSystem.FileSystem> {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    if (!(yield* fsOp(fs.exists(dir)))) return false;
    const stat = yield* fsOp(fs.stat(dir));
    if (stat.type !== "Directory") return false;
    for (const entry of yield* fsOp(fs.readDirectory(dir))) {
      if (entry === "node_modules" || entry === "dist") continue;
      const fullPath = resolve(dir, entry);
      const childStat = yield* fsOp(fs.stat(fullPath));
      if (childStat.type === "Directory") {
        if (yield* hasTestsIn(fullPath)) return true;
      } else if (entry.endsWith(TEST_FILE_SUFFIX)) {
        return true;
      }
    }
    return false;
  });
}

function* runTypecheck(rootDir: string): Effect.fn.Return<void, string, HookDeps> {
  const fs = yield* FileSystem.FileSystem;
  const osPlatform = yield* OSPlatform;
  const { os } = yield* osPlatform.getCurrentPlatform();
  const tscBinary = resolve(rootDir, "node_modules", ".bin", os === "win32" ? "tsc.cmd" : "tsc");
  if (!(yield* fsOp(fs.exists(tscBinary)))) {
    return yield* Effect.fail("TypeScript is required to audit a resource provider. Install typescript as a devDependency.");
  }
  const tsconfigPath = resolve(rootDir, "tsconfig.json");
  yield* Effect.logInfo("Typechecking with tsc --noEmit -p tsconfig.json");
  const { exitCode } = yield* osPlatform.spawnProcess({
    command: tscBinary,
    args: ["--noEmit", "-p", tsconfigPath],
    cwd: rootDir,
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  });
  if (exitCode !== 0) {
    return yield* Effect.fail(`tsc --noEmit failed with exit code ${exitCode}`);
  }
}

function* runUnitTests(rootDir: string): Effect.fn.Return<void, string, HookDeps> {
  const osPlatform = yield* OSPlatform;
  const dirsWithTests: Array<string> = [];
  for (const dir of TEST_DIRECTORIES) {
    if (yield* hasTestsIn(resolve(rootDir, dir))) {
      dirsWithTests.push(dir);
    }
  }
  if (dirsWithTests.length === 0) {
    yield* Effect.logInfo("No unit test files found under src/ or test/");
    return;
  }
  yield* Effect.logInfo(`Running unit tests in ${dirsWithTests.join(", ")}`);
  const { exitCode } = yield* osPlatform.spawnProcess({
    command: "bun",
    args: ["test", ...dirsWithTests],
    cwd: rootDir,
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  });
  if (exitCode !== 0) {
    return yield* Effect.fail(`bun test exited with code ${exitCode}`);
  }
}

function* validateBuiltStep(): Effect.fn.Return<void, string, FileSystem.FileSystem> {
  const rootDir = yield* packageRootDir;
  const manifest = yield* loadManifest();
  const extracted = yield* inspectBuiltProvider({
    rootDir,
    packageName: manifest.name,
    configuredKind: manifest.jive.provider?.kind,
  });
  yield* verifyBuiltManifestMatches({ rootDir, expected: extracted });
  yield* Effect.logInfo(
    `Validated resource provider "${extracted.kind}" (export "${extracted.exportName}", ${extracted.resourceTypes.length} resource type(s))`,
  );
}

export const validateCommand = makeCicdCommand(
  "validate",
  "validate the built resource provider contract and dist/base/package.json's jive.resourceProvider metadata",
  validateBuiltStep,
);

/** The six hooks Jive's reusable pipeline calls, by the names `CICD_API.md` gives them. */
export const cicd = {
  "get-config": makeCicdCommand(
    "get-config",
    "validate package.json as a resource provider, then print the validated jive config as JSON",
    function* () {
      yield* loadManifest();
      yield* runLibraryHook("get-config");
    },
  ),
  build: makeCicdCommand(
    "build",
    "build the resource provider library, validate its provider contract, and write jive.resourceProvider into dist/base/package.json",
    function* () {
      const rootDir = yield* packageRootDir;
      const manifest = yield* loadManifest();
      yield* resolveCopyEntries({ rootDir, copy: manifest.jive.library.copy, extraReservedPaths: [] });
      yield* runLibraryHook("build");

      const fs = yield* FileSystem.FileSystem;
      const extracted = yield* pipe(
        inspectBuiltProvider({
          rootDir,
          packageName: manifest.name,
          configuredKind: manifest.jive.provider?.kind,
        }),
        Effect.onError(() => Effect.ignore(fs.remove(resolve(rootDir, BUILT_BASE_DIR), { recursive: true, force: true }))),
      );
      yield* writeResourceProviderManifest({ rootDir, manifest: extracted });
      yield* writePackageSchema(rootDir);
      yield* Effect.logInfo(
        `Wrote jive.resourceProvider for "${extracted.kind}" (export "${extracted.exportName}", ${extracted.resourceTypes.length} resource type(s)) into dist/base/package.json`,
      );
    },
  ),
  audit: makeCicdCommand(
    "audit",
    "typecheck, run unit tests, and validate the built resource provider contract and jive.resourceProvider metadata",
    function* () {
      const rootDir = yield* packageRootDir;
      yield* loadManifest();
      yield* runTypecheck(rootDir);
      yield* runUnitTests(rootDir);
      yield* validateBuiltStep();
    },
  ),
  "deploy-plan": makeCicdCommand(
    "deploy-plan",
    "print whether this environment has a version to publish, as jive-abstract-library decides it",
    function* () {
      yield* runLibraryHook("deploy-plan");
    },
  ),
  "upload-artifacts": makeCicdCommand(
    "upload-artifacts",
    "jive-abstract-library's upload-artifacts",
    function* () {
      yield* runLibraryHook("upload-artifacts");
    },
  ),
  deploy: makeCicdCommand(
    "deploy",
    "verify jive.resourceProvider in dist/base/package.json and publish the built package with jive-abstract-library",
    function* () {
      const rootDir = yield* packageRootDir;
      yield* readPublishedResourceProviderManifest(rootDir);
      yield* runLibraryHook("deploy");
    },
  ),
};
