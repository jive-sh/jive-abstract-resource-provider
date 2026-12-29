import { BunFileSystem } from "@effect/platform-bun";
import { Effect, FileSystem, Formatter, Schema, pipe } from "effect";
import {
  loadPackageJson,
  makeCicdCommandFactory,
  packageRootDir,
  resolveCopyEntries,
  runLibraryHook,
  withCiStepTiming,
  type LibraryHook,
} from "jive-abstract-library";
import { resolve } from "node:path";
import { name as PACKAGE_NAME } from "../../../package.json";
import type { ResourceProviderManifest } from "../public/resource-provider-manifest";
import {
  BUILT_BASE_DIR,
  fsOp,
  inspectBuiltProvider,
  readPublishedResourceProviderManifest,
  verifyBuiltManifestMatches,
  writeResourceProviderManifest,
} from "./inspect-provider";
import { configuredKindOf, genPackageJsonSchema, ResourceProviderPackageJsonSchema } from "./manifest";

/**
 * The CI/CD hooks of `jive-abstract-resource-provider`. A resource provider is a library with a contract, so each hook
 * is jive-abstract-library's: `runLibraryHook` runs the version of that library this package depends on, whichever one the
 * provider itself installs, so every provider is checked by the same rules. This package adds:
 * - `build-plan` checks package.json against the resource provider schema first, then delegates to `jive-library cicd build-plan`.
 * - `get-config` remains as a transitional legacy fallback for unmigrated resource providers using `jive.cicd`.
 * - `build` validates the built provider contract, writes `jive.resourceProvider` into `dist/base/package.json`, and
 *   refreshes `package.schema.json`.
 * - `audit` validates the built provider contract again, and that `jive.resourceProvider` is what it says.
 * - `deploy-plan` checks package.json against the resource provider schema first, then delegates to `jive-library cicd deploy-plan`.
 * - `deploy` refuses a build without `jive.resourceProvider`.
 */

const PACKAGE_SCHEMA_FILE = "package.schema.json";

const { makeCicdCommand } = makeCicdCommandFactory(BunFileSystem.layer, { abstraction: PACKAGE_NAME });

function* loadManifest() {
  return yield* loadPackageJson(ResourceProviderPackageJsonSchema);
}

/** Writes the resource-provider JSON Schema to `package.schema.json` for editor validation. */
function* writePackageSchema(rootDir: string): Effect.fn.Return<void, string, FileSystem.FileSystem> {
  const fs = yield* FileSystem.FileSystem;
  const document = Schema.toJsonSchemaDocument(yield* genPackageJsonSchema);
  yield* fsOp(fs.writeFileString(resolve(rootDir, PACKAGE_SCHEMA_FILE), `${Formatter.formatJson(document, { space: 2 })}\n`));
}

/** Validates the provider the build left in `dist/base`, and answers with its manifest. */
function* inspectBuild(rootDir: string): Effect.fn.Return<ResourceProviderManifest, string, FileSystem.FileSystem> {
  const manifest = yield* loadManifest();
  return yield* inspectBuiltProvider({ rootDir, packageName: manifest.name, maybeConfiguredKind: configuredKindOf(manifest) });
}

const describe = ({ kind, exportName, resourceTypes }: ResourceProviderManifest): string =>
  `"${kind}" (export "${exportName}", ${resourceTypes.length} resource type(s))`;

function* validateBuiltStep(): Effect.fn.Return<void, string, FileSystem.FileSystem> {
  const rootDir = yield* packageRootDir;
  const extracted = yield* inspectBuild(rootDir);
  yield* verifyBuiltManifestMatches({ rootDir, expected: extracted });
  yield* Effect.logInfo(`Validated resource provider ${describe(extracted)}`);
}

export const validateCommand = makeCicdCommand(
  "validate",
  "validate the built resource provider contract and dist/base/package.json's jive.resourceProvider metadata",
  validateBuiltStep,
);

function delegatingHook(hook: LibraryHook, description: string) {
  return makeCicdCommand(hook, description, function* () {
    yield* runLibraryHook(hook);
  });
}

/** The hooks Jive's reusable pipeline calls, by the names `CICD_API.md` gives them. */
export const cicd = {
  "build-plan": makeCicdCommand(
    "build-plan",
    "validate package.json as a resource provider, then print the CI/CD build plan as jive-abstract-library does",
    function* () {
      yield* loadManifest();
      yield* runLibraryHook("build-plan");
    },
  ),
  "get-config": makeCicdCommand(
    "get-config",
    "legacy fallback: validate package.json as a resource provider, then print the validated jive config as jive-abstract-library does",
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
      yield* withCiStepTiming(
        "build:provider-manifest",
        Effect.gen(function* () {
          const extracted = yield* pipe(
            Effect.gen(() => inspectBuild(rootDir)),
            Effect.onError(() => Effect.ignore(fs.remove(resolve(rootDir, BUILT_BASE_DIR), { recursive: true, force: true }))),
          );
          yield* writeResourceProviderManifest({ rootDir, manifest: extracted });
          yield* writePackageSchema(rootDir);
          yield* Effect.logInfo(`Wrote jive.resourceProvider for ${describe(extracted)} into dist/base/package.json`);
        }),
      );
    },
  ),
  audit: makeCicdCommand(
    "audit",
    "type-check, test, lint and format-check the package's own code, then validate the built resource provider contract and jive.resourceProvider metadata",
    function* () {
      yield* loadManifest();
      yield* runLibraryHook("audit");
      yield* withCiStepTiming("audit:validate-provider", Effect.gen(validateBuiltStep));
    },
  ),
  "deploy-plan": makeCicdCommand(
    "deploy-plan",
    "validate package.json as a resource provider, then print the unified deploy plan (or legacy per-environment deploy decision when JIVE_DEPLOY_ENVIRONMENT is set), as jive-abstract-library decides it",
    function* () {
      yield* loadManifest();
      yield* runLibraryHook("deploy-plan");
    },
  ),
  "upload-artifacts": delegatingHook("upload-artifacts", "jive-abstract-library's upload-artifacts"),
  deploy: makeCicdCommand(
    "deploy",
    "verify jive.resourceProvider in dist/base/package.json and publish the built package with jive-abstract-library",
    function* () {
      yield* readPublishedResourceProviderManifest(yield* packageRootDir);
      yield* runLibraryHook("deploy");
    },
  ),
};
