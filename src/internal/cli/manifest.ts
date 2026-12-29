import { Effect, Option, Record, Result, Schema, Struct } from "effect";
import {
  discoverLibrarySchema,
  GENERATED_PACKAGE_JSON_FIELDS,
  LibrarySchema,
  makeJivePackageJsonSchema,
  packageRootDir,
  type PackageJsonSchemaGenerator,
} from "jive-abstract-library";
import { expectedKindForPackageName, KindSchema, RESOURCE_PROVIDER_MANIFEST_KEY } from "../public/resource-provider-manifest";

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
  description:
    'Optional provider kind override for org-scoped packages (e.g. "@acme/billing-provider" with {"kind": "billing"}). Ecosystem packages must be named "jive-resource-provider-<kind>".',
});
export type ProviderConfig = Schema.Schema.Type<typeof ProviderConfigSchema>;

const BUILD_PLAN_SCRIPT = "jive:cicd:build:plan";

const generatedFields = Struct.Record(GENERATED_PACKAGE_JSON_FIELDS, Schema.optionalKey(Schema.Never));

/** What a resource provider's package.json sets as `jive.provider.kind`. */
export const configuredKindOf = (packageJson: { readonly jive: { readonly provider: Option.Option<ProviderConfig> } }): Option.Option<string> =>
  Option.map(packageJson.jive.provider, ({ kind }) => kind);

const makeResourceProviderSchema = (library: typeof LibrarySchema) =>
  Schema.Struct({
    ...makeJivePackageJsonSchema({
      library,
      provider: Schema.OptionFromOptionalKey(ProviderConfigSchema),
      [RESOURCE_PROVIDER_MANIFEST_KEY]: Schema.optionalKey(Schema.Never),
    }).fields,
    ...generatedFields,
  }).check(
    Schema.makeFilter((packageJson) => {
      const expected = expectedKindForPackageName({ packageName: packageJson.name, maybeConfiguredKind: configuredKindOf(packageJson) });
      const hasBuildPlan = Option.isSome(Option.fromUndefinedOr(packageJson.scripts[BUILD_PLAN_SCRIPT]));
      const hasCicd = Option.isSome(packageJson.jive.cicd);
      const problems = [
        ...(hasBuildPlan || hasCicd ? [] : [`jive.cicd is required when scripts does not define "${BUILD_PLAN_SCRIPT}"`]),
        ...(Option.exists(packageJson.peerDependencies, Record.has("convex"))
          ? []
          : [`"convex" must be in peerDependencies: connectors and consumers share one Convex copy`]),
        ...(Result.isFailure(expected) ? [expected.failure] : []),
      ];
      return problems.length === 0 ? true : problems.join("\n");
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
