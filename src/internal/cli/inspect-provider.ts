import { Effect, FileSystem, Result, Schema, SchemaIssue, pipe } from "effect";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  extractResourceProviderManifest,
  RESOURCE_PROVIDER_MANIFEST_KEY,
  ResourceProviderManifestSchema,
  type ResourceProviderManifest,
} from "../public/resource-provider-manifest";

/**
 * Loads a built resource provider package (`dist/base/dist/index.js`), validates its exported
 * `ResourceProviderDefinition` against the full contract, and reads/writes/verifies the serialized
 * `jive.resourceProvider` metadata in `dist/base/package.json`.
 */

export const BUILT_BASE_DIR = join("dist", "base");
export const BUILT_ENTRY_PATH = join(BUILT_BASE_DIR, "dist", "index.js");
export const BUILT_MANIFEST_PATH = join(BUILT_BASE_DIR, "package.json");

const formatSchemaError = SchemaIssue.makeFormatterDefault();

const fsOp = <A>(effect: Effect.Effect<A, { readonly message: string }>): Effect.Effect<A, string> =>
  Effect.mapError(effect, (error) => error.message);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const loadEntryExports = (entryPath: string): Effect.Effect<Readonly<Record<string, unknown>>, string> =>
  Effect.tryPromise({
    try: async (): Promise<Readonly<Record<string, unknown>>> => {
      // Cache-busting query string ensures repeated loads in tests or rebuilds read current disk contents.
      const url = `${pathToFileURL(resolve(entryPath)).href}?t=${Date.now()}-${Math.random().toString(36).slice(2)}`;
      const mod: unknown = await import(url);
      return isRecord(mod) ? { ...mod } : {};
    },
    catch: (error) => `${entryPath} could not be imported: ${error instanceof Error ? error.message : String(error)}`,
  });

/** Loads the built entry point, validates the provider contract, and returns the serialized manifest. */
export const inspectBuiltProvider = (input: {
  readonly rootDir: string;
  readonly packageName: string;
  readonly configuredKind?: string | undefined;
}): Effect.Effect<ResourceProviderManifest, string, FileSystem.FileSystem> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const entryPath = resolve(input.rootDir, BUILT_ENTRY_PATH);
    if (!(yield* fsOp(fs.exists(entryPath)))) {
      return yield* Effect.fail(
        `${BUILT_ENTRY_PATH} is missing: export your resource provider from src/index.ts and run \`bun run jive:cicd:build\` first`,
      );
    }

    const entry = yield* loadEntryExports(entryPath);
    const extracted = extractResourceProviderManifest({
      packageName: input.packageName,
      configuredKind: input.configuredKind,
      entry,
    });
    if (Result.isFailure(extracted)) {
      const details = extracted.failure.map((problem) => `  - ${problem}`).join("\n");
      return yield* Effect.fail(`Resource provider contract validation failed for ${input.packageName}:\n${details}`);
    }
    return extracted.success;
  });

/** Reads and parses `dist/base/package.json`. */
const readBuiltManifestJson = (rootDir: string): Effect.Effect<Record<string, unknown>, string, FileSystem.FileSystem> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const manifestPath = resolve(rootDir, BUILT_MANIFEST_PATH);
    if (!(yield* fsOp(fs.exists(manifestPath)))) {
      return yield* Effect.fail(`${BUILT_MANIFEST_PATH} is missing: run \`bun run jive:cicd:build\` first`);
    }
    const text = yield* fsOp(fs.readFileString(manifestPath));
    const parsed = yield* Effect.try({
      try: () => JSON.parse(text) as unknown,
      catch: (error) => `${BUILT_MANIFEST_PATH} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    });
    if (!isRecord(parsed)) {
      return yield* Effect.fail(`${BUILT_MANIFEST_PATH} must contain a JSON object`);
    }
    return parsed;
  });

/** Writes `jive.resourceProvider` into `dist/base/package.json`, preserving any existing `jive` fields. */
export const writeResourceProviderManifest = (input: {
  readonly rootDir: string;
  readonly manifest: ResourceProviderManifest;
}): Effect.Effect<void, string, FileSystem.FileSystem> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const built = yield* readBuiltManifestJson(input.rootDir);
    const existingJive = isRecord(built["jive"]) ? built["jive"] : {};
    const updated: Record<string, unknown> = {
      ...built,
      jive: {
        ...existingJive,
        [RESOURCE_PROVIDER_MANIFEST_KEY]: input.manifest,
      },
    };
    const manifestPath = resolve(input.rootDir, BUILT_MANIFEST_PATH);
    yield* fsOp(fs.writeFileString(manifestPath, `${JSON.stringify(updated, null, 2)}\n`));
  });

/** Reads and validates `jive.resourceProvider` from `dist/base/package.json`. */
export const readPublishedResourceProviderManifest = (
  rootDir: string,
): Effect.Effect<ResourceProviderManifest, string, FileSystem.FileSystem> =>
  Effect.gen(function* () {
    const built = yield* readBuiltManifestJson(rootDir);
    const jiveBlock = built["jive"];
    if (!isRecord(jiveBlock) || !Object.hasOwn(jiveBlock, RESOURCE_PROVIDER_MANIFEST_KEY)) {
      return yield* Effect.fail(
        `${BUILT_MANIFEST_PATH} is missing jive.${RESOURCE_PROVIDER_MANIFEST_KEY}: run \`bun run jive:cicd:build\` first`,
      );
    }
    return yield* pipe(
      Schema.decodeUnknownEffect(ResourceProviderManifestSchema, { onExcessProperty: "error" })(jiveBlock[RESOURCE_PROVIDER_MANIFEST_KEY]),
      Effect.catchTag("SchemaError", (error) =>
        Effect.fail(`${BUILT_MANIFEST_PATH} has an invalid jive.${RESOURCE_PROVIDER_MANIFEST_KEY} block:\n${formatSchemaError(error.issue)}`),
      ),
    );
  });

/** Verifies that `dist/base/package.json` holds a `jive.resourceProvider` block matching the built provider. */
export const verifyBuiltManifestMatches = (input: {
  readonly rootDir: string;
  readonly expected: ResourceProviderManifest;
}): Effect.Effect<void, string, FileSystem.FileSystem> =>
  Effect.gen(function* () {
    const published = yield* readPublishedResourceProviderManifest(input.rootDir);
    if (JSON.stringify(published) !== JSON.stringify(input.expected)) {
      return yield* Effect.fail(
        `${BUILT_MANIFEST_PATH}'s jive.${RESOURCE_PROVIDER_MANIFEST_KEY} does not match the built provider in ${BUILT_ENTRY_PATH}; re-run \`bun run jive:cicd:build\``,
      );
    }
  });
