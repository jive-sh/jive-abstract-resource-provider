import { Effect, Option, Result, Schema } from "effect";
import {
  discoverLibrarySchema,
  GENERATED_PACKAGE_JSON_FIELDS,
  LibrarySchema,
  makeJivePackageJsonSchema,
  packageRootDir,
  type PackageJsonSchemaGenerator,
} from "jive-abstract-library";
import {
  expectedKindForPackageName,
  KindSchema,
  RESOURCE_PROVIDER_MANIFEST_KEY,
} from "../public/resource-provider-manifest";

/**
 * The shape of a resource provider package's source `package.json`: everything a library built by
 * `jive-abstract-library` has, plus:
 * - `"convex"` in `peerDependencies` (so connectors and apps share one Convex runtime copy),
 * - an optional `jive.provider` block (`{ kind }`) for org-scoped packages whose name does not match
 *   `@<org>/resource-provider-<kind>`,
 * - `jive.resourceProvider` forbidden in source manifests because the build writes it into `dist/base/package.json`.
 */

export const ProviderConfigSchema = Schema.Struct({
  kind: KindSchema,
}).annotate({
  description: 'Optional provider kind override for org-scoped packages (e.g. "@acme/billing-provider" with {"kind": "billing"}). Ecosystem packages must be named "jive-resource-provider-<kind>".',
});
export type ProviderConfig = Schema.Schema.Type<typeof ProviderConfigSchema>;

const generatedFields = Object.fromEntries(
  GENERATED_PACKAGE_JSON_FIELDS.map((field) => [field, Schema.optionalKey(Schema.Never)]),
) as { readonly [Field in (typeof GENERATED_PACKAGE_JSON_FIELDS)[number]]: Schema.optionalKey<typeof Schema.Never> };

const hasConvexPeer = (peerDependencies: Option.Option<Readonly<Record<string, string>>>): boolean =>
  Option.exists(peerDependencies, (record) => record["convex"] !== undefined);

const makeResourceProviderSchema = (library: typeof LibrarySchema) =>
  Schema.Struct({
    ...makeJivePackageJsonSchema({
      library,
      provider: Schema.optionalKey(ProviderConfigSchema),
      [RESOURCE_PROVIDER_MANIFEST_KEY]: Schema.optionalKey(Schema.Never),
    }).fields,
    ...generatedFields,
  }).check(
    Schema.makeFilter((packageJson) => {
      const problems: Array<string> = [];
      if (!hasConvexPeer(packageJson.peerDependencies)) {
        problems.push(`"convex" must be in peerDependencies: connectors and consumers share one Convex copy`);
      }
      const expected = expectedKindForPackageName({
        packageName: packageJson.name,
        configuredKind: packageJson.jive.provider?.kind,
      });
      if (Result.isFailure(expected)) {
        problems.push(expected.failure);
      }
      return problems.length === 0 ? undefined : problems.join("\n");
    }),
  );

/** The source `package.json` schema for packages extending `jive-abstract-resource-provider`. */
export const ResourceProviderPackageJsonSchema = makeResourceProviderSchema(LibrarySchema);
export type ResourceProviderPackageJson = Schema.Schema.Type<typeof ResourceProviderPackageJsonSchema>;

/**
 * The schema `jive-resource-provider dev` and `jive-resource-provider cicd build` write to `package.schema.json`:
 * narrows `jive.library.daemons` and `jive.library.copy` to the package's actual files.
 */
export const genPackageJsonSchema: PackageJsonSchemaGenerator = Effect.gen(function* () {
  const rootDir = yield* packageRootDir;
  const library = yield* discoverLibrarySchema({ rootDir, extraReservedPaths: [] });
  return makeResourceProviderSchema(library);
});
