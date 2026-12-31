import { BunFileSystem } from "@effect/platform-bun";
import { Effect, FileSystem, Option, pipe } from "effect";
import {
  AuditBuildTargetMode,
  AuditPhaseTrigger,
  BaseAuditMode,
  PACKAGE_SCHEMA_FILE,
  TEST_FILE,
  buildPackageManifest,
  defineAuditCommand,
  loadPackageJson,
  loadPackageJsonIn,
  makeCicdCommandFactory,
  packageRootDir,
  resolveCopyEntries,
  runLibraryHook,
  withCiStepTiming,
  writePackageSchema,
  type AuditPhase,
  type LibraryHook,
} from "jive-abstract-library";
import { resolve } from "node:path";
import { name as PACKAGE_NAME } from "../../../package.json";
import type { ResourceProviderManifest } from "../public/resource-provider-manifest";
import {
  BUILT_BASE_DIR,
  inspectBuiltProvider,
  readPublishedResourceProviderManifest,
  verifyBuiltManifestMatches,
  writeResourceProviderManifest,
} from "./inspect-provider";
import { configuredKindOf, genPackageJsonSchema, ResourceProviderPackageJsonSchema, type ResourceProviderPackageJson } from "./manifest";

/**
 * The CI/CD hooks of `jive-abstract-resource-provider`. A resource provider is a library with a contract, so each hook
 * is jive-abstract-library's: `runLibraryHook` runs the version of that library this package depends on, whichever one the
 * provider itself installs, so every provider is checked by the same rules. This package adds:
 * - `build-plan` checks package.json against the resource provider schema first, then delegates to `jive-library cicd build-plan`.
 * - `get-config` remains as a transitional legacy fallback for unmigrated resource providers using `jive.cicd`.
 * - `build` validates package.json and writes `package.schema.json`, runs `jive-library cicd build`, restores the
 *   resource-provider `package.schema.json`, validates the built provider contract, and writes `jive.resourceProvider`
 *   into `dist/base/package.json`.
 * - `audit` inherits `defineAuditCommand` (validating `package.json` and `package.schema.json`, delegating core library
 *   checks with `--all` / `JIVE_AUDIT_FULL` forwarding, and running the scoped `validate-provider` phase).
 * - `deploy-plan` checks package.json against the resource provider schema first, then delegates to `jive-library cicd deploy-plan`.
 * - `deploy` refuses a build without `jive.resourceProvider`.
 */

const { makeCicdCommand } = makeCicdCommandFactory(BunFileSystem.layer, { abstraction: PACKAGE_NAME });

function* loadManifest() {
  return yield* loadPackageJson(ResourceProviderPackageJsonSchema);
}

function manifestCheckInput(rootDir: string) {
  return {
    rootDir,
    schema: ResourceProviderPackageJsonSchema,
    maybeJsonSchema: Option.some(genPackageJsonSchema),
  };
}

function validateCopy(rootDir: string) {
  return (manifest: ResourceProviderPackageJson) => Effect.asVoid(resolveCopyEntries({ rootDir, copy: manifest.jive.library.copy, extraReservedPaths: [] }));
}

/** Validates the provider the build left in `dist/base`, and answers with its manifest. */
function* inspectBuild(rootDir: string): Effect.fn.Return<ResourceProviderManifest, string, FileSystem.FileSystem> {
  const manifest = yield* loadPackageJsonIn({ rootDir, schema: ResourceProviderPackageJsonSchema });
  return yield* inspectBuiltProvider({ rootDir, packageName: manifest.name, maybeConfiguredKind: configuredKindOf(manifest) });
}

const describe = ({ kind, exportName, resourceTypes }: ResourceProviderManifest): string =>
  `"${kind}" (export "${exportName}", ${resourceTypes.length} resource type(s))`;

function* validateBuiltAt(rootDir: string): Effect.fn.Return<void, string, FileSystem.FileSystem> {
  const extracted = yield* inspectBuild(rootDir);
  yield* verifyBuiltManifestMatches({ rootDir, expected: extracted });
  yield* Effect.logInfo(`Validated resource provider ${describe(extracted)}`);
}

function* validateBuiltStep(): Effect.fn.Return<void, string, FileSystem.FileSystem> {
  yield* validateBuiltAt(yield* packageRootDir);
}

const validateBuiltProviderPhase: AuditPhase<FileSystem.FileSystem> = {
  id: "validate-provider",
  timingStep: "audit:validate-provider",
  trigger: AuditPhaseTrigger.OnAffectedFiles({
    match: (path) => path === "package.json" || (path.startsWith("src/") && !TEST_FILE.test(path)),
  }),
  run: ({ context }) => Effect.gen(() => validateBuiltAt(context.rootDir)),
};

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
    "validate package.json, build the resource provider library, validate its provider contract, write jive.resourceProvider into dist/base/package.json, and write package.schema.json",
    function* () {
      const rootDir = yield* packageRootDir;
      yield* buildPackageManifest(manifestCheckInput(rootDir), validateCopy(rootDir));
      const restoreSchema = () => Effect.ignore(writePackageSchema({ rootDir, schema: genPackageJsonSchema }));
      yield* pipe(runLibraryHook("build"), Effect.onError(restoreSchema));
      // jive-library cicd build rewrites package.schema.json with its library-only schema; restore this
      // abstract's full schema (including jive.provider and forbidding jive.resourceProvider) so editors see it.
      if (yield* writePackageSchema({ rootDir, schema: genPackageJsonSchema })) {
        yield* Effect.logInfo(`Updated ${PACKAGE_SCHEMA_FILE}`);
      }

      const fs = yield* FileSystem.FileSystem;
      yield* withCiStepTiming(
        "build:provider-manifest",
        Effect.gen(function* () {
          const extracted = yield* pipe(
            Effect.gen(() => inspectBuild(rootDir)),
            Effect.onError(() => Effect.ignore(fs.remove(resolve(rootDir, BUILT_BASE_DIR), { recursive: true, force: true }))),
          );
          yield* writeResourceProviderManifest({ rootDir, manifest: extracted });
          yield* Effect.logInfo(`Wrote jive.resourceProvider for ${describe(extracted)} into dist/base/package.json`);
        }),
      );
    },
  ),
  audit: defineAuditCommand({
    abstraction: PACKAGE_NAME,
    description:
      "validate package.json and package.schema.json, type-check, run affected tests, lint and format-check the package's own code, then validate the built resource provider contract and jive.resourceProvider metadata",
    layer: BunFileSystem.layer,
    maybeManifest: Option.some({
      schema: ResourceProviderPackageJsonSchema,
      maybeJsonSchema: Option.some(genPackageJsonSchema),
      validate: (manifest: ResourceProviderPackageJson) =>
        Effect.gen(function* () {
          const rootDir = yield* packageRootDir;
          yield* resolveCopyEntries({ rootDir, copy: manifest.jive.library.copy, extraReservedPaths: [] });
        }),
    }),
    globalInputMatchers: [],
    lintExtensions: [],
    phases: [validateBuiltProviderPhase],
    buildTargetMode: AuditBuildTargetMode.LibraryDefault(),
    baseAuditMode: BaseAuditMode.DelegateToLibraryCli(),
  }),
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
