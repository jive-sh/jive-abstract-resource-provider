# jive-abstract-resource-provider

The [Jive](https://github.com/jive-sh/jive) abstract that every resource provider package extends. A resource provider
(`jive-resource-provider-<kind>`, such as `jive-resource-provider-observability` or
`jive-resource-provider-object-store`) declares the resource types, ID formats, permissions, and custom operations for
one kind of external system, and `jive-connector-<system>` packages implement it. Its CLI is `jive-resource-provider`.

| Package | Role |
| --- | --- |
| `jive-abstract-resource-provider` | The shared provider DSL, wire validators, contract validator, published manifest schema, and `jive-resource-provider` CLI |
| `jive-resource-provider-<kind>` | One ecosystem resource provider interface (e.g. `jive-resource-provider-observability`), scaffolded with `jive create resource provider` |
| `jive-connector-<system>` | A Convex component implementing one or more resource providers for a concrete external system |

## Creating a resource provider

```sh
jive create resource provider --kind observability
```

`jive create resource provider` renders `src/template/` into `packages/jive-resource-provider-<kind>` with the six
`jive:cicd:*` scripts pointing at `jive-resource-provider`, a starter `defineResourceProvider` definition, and unit
tests.

## Public TypeScript API

The main entry (`src/index.ts`) is pure TypeScript + Convex validators + Effect `Schema` with no CLI, Bun, or Node
imports, so Convex components (`jive-connector-<system>`), `jive-abstract-connector`, and browser apps (`@jive-sh/app`)
can import it directly.

- **Provider DSL**: `defineResourceProvider` (and alias `defineProvider`), `defineResourceType`, `resourceTypeNamed`
- **ID formats**: `segmentedId`, `isSafeId`, `readSegmentedIdMetadata`, and types `IdFormat`, `IdPart`, `ParsedId`, `SegmentedIdMetadata`
- **Contract types**: `ResourceProviderDefinition` (and alias `ProviderDefinition`), `ResourceTypeDefinition`, `OperationDefinition`, `OperationArgs`, `Shape`, `ResourceTypeApi`, `ConnectionApi`, `ProviderComponentApi`, `ConnectorComponentApi`, `TypesOf`, `ResourceTypeRef`
- **Shared wire validators**: `connection`, `caller`, `grant`, `job`, `resourceTypeRef`, `offer`, `systemRequest`, `credentialRequest`, `exportedConnection`, `importedConnection`, `missing`, `refused`, `personNeeded`, `passkeyApproval`, `connected`, `issued`, `unavailable`, `disconnected`, `ensuredOf`, `listedOf`
- **Manifest & validation**: `RESOURCE_PROVIDER_MANIFEST_KEY`, `RESOURCE_PROVIDER_PACKAGE_PREFIX`, `STANDARD_CRUD_ACTIONS`, `RESERVED_OPERATION_ARGUMENTS`, `KindSchema`, `IdentifierSchema`, `ResourceTypeNameSchema`, `isValidResourceTypeName`, `ResourceProviderManifestSchema`, `SerializedResourceTypeSchema`, `SerializedOperationSchema`, `SerializedIdArgumentSchema`, `SerializedValidatorSchema`, `SerializedObjectFieldSchema`, `serializeValidator`, `validateResourceProvider`, `extractResourceProviderManifest`, `expectedKindForPackageName`

```ts
import { v } from "convex/values";
import {
  defineResourceProvider,
  defineResourceType,
  segmentedId,
  type ProviderComponentApi,
} from "jive-abstract-resource-provider";

export const monitorId = segmentedId({
  parts: [
    { name: "project", allowed: /^[a-z0-9-]+$/ },
    { name: "name", allowed: /^[a-z0-9._-]+$/ },
  ],
  ignoresCase: false,
  reach: "project",
});

export const observability = defineResourceProvider({
  kind: "observability",
  resourceTypes: {
    monitor: defineResourceType({
      module: "monitors",
      label: "Monitors",
      description: "Monitors and alert checks",
      spec: v.object({ project: v.string(), name: v.string() }),
      resource: v.object({ id: v.string(), project: v.string(), name: v.string() }),
      changes: v.object({}),
      parent: v.object({}),
      id: monitorId,
      createdIn: {
        id: monitorId,
        read: monitorId.ofParts,
        write: (_spec, { parts }) => ({ project: parts["project"]!, name: parts["name"]! }),
      },
      listedIn: { id: null, read: () => "everything", write: (parent) => parent },
      idAfter: () => "unchanged",
      permissions: ["read", "write"],
      requires: { create: "write", get: "read", list: "read", update: "write", remove: "write" },
      operations: {},
    }),
  },
});

export type ObservabilityComponentApi<Name extends string | undefined = string | undefined> =
  ProviderComponentApi<typeof observability, Name>;
```

## Package manifest rules

An extending package's source `package.json` follows `jive-abstract-library`'s manifest shape with three additions:

1. `"convex"` must be declared in `peerDependencies` so connectors and consumers share one Convex copy.
2. Package naming determines the required `provider.kind`:
   - Ecosystem packages must be named `jive-resource-provider-<kind>` (lowercase kebab-case `<kind>`), and `provider.kind` must equal `<kind>`.
   - Org-scoped packages must either be named `@<org>/resource-provider-<kind>` or declare `"jive": { ..., "provider": { "kind": "<kind>" } }`.
3. `jive.resourceProvider` is reserved for the build output and must not be set in a source `package.json`.

## The `jive-resource-provider` CLI

Extending packages wire their scripts to `jive-resource-provider`:

- `jive-resource-provider cicd get-config`: validates `package.json` against the resource-provider schema and delegates to `jive-library cicd get-config`.
- `jive-resource-provider cicd build`: validates `package.json` and `jive.library.copy`, runs `jive-library cicd build`, loads `dist/base/dist/index.js`, runs full contract validation, writes `jive.resourceProvider` into `dist/base/package.json`, and refreshes `package.schema.json`. If validation fails, `dist/base` is removed and the build exits nonzero.
- `jive-resource-provider cicd audit`: validates `package.json`, runs `tsc --noEmit -p tsconfig.json` and `bun test` (when `*.test.ts` files exist in `src/` or `test/`), re-validates the built provider contract, and verifies `dist/base/package.json`'s `jive.resourceProvider` matches the built export.
- `jive-resource-provider cicd deploy-plan`: delegates to `jive-library cicd deploy-plan`.
- `jive-resource-provider cicd upload-artifacts`: delegates to `jive-library cicd upload-artifacts`.
- `jive-resource-provider cicd deploy`: verifies `jive.resourceProvider` in `dist/base/package.json` and delegates to `jive-library cicd deploy`.
- `jive-resource-provider validate`: validates the source manifest, built provider export, and `dist/base/package.json`'s `jive.resourceProvider` block.
- `jive-resource-provider dev`: watches the package and keeps `package.schema.json` up to date while editing.

## Contract validation

Both `build` and `audit` load the built main entry and fail on any violation of:

1. **Single export (or unique strict-superset variant)**: `src/index.ts` must export at least one `ResourceProviderDefinition`, and every exported `ResourceProviderDefinition` must pass full contract validation under a valid non-reserved JavaScript identifier and match the package's required `kind`. Packages normally export one provider; multiple exports are allowed only when one unique strict-superset export's `resourceTypes` keys strictly include every other export's keys and all overlapping serialized `resourceTypes` match identically (for example, a base `backendHost` `{ server }` alongside `backendHostWithDeployments` `{ server, deployment }`), in which case `jive.resourceProvider` is emitted from that superset export. Disjoint exports, identical-key duplicates, conflicting overlapping definitions, and differing `kind` values fail validation.
2. **Name and kind alignment**: `provider.kind` must be lowercase kebab-case and match the package name (`jive-resource-provider-<kind>` or org-scoped name / `jive.provider.kind`).
3. **Valid resource type names and unique modules**: every `resourceTypes` key must match JavaScript property-key identifier syntax (`^[A-Za-z_$][A-Za-z0-9_$]*$`) and cannot be an Object prototype property name (`__proto__`, `constructor`, `prototype`); JavaScript reserved words such as `"package"` are allowed as resource type keys because they are object properties, not JS bindings. Every resource type's `module` and every custom operation name must still be a valid non-reserved JavaScript identifier, and `module` must be unique and not `"connection"`.
4. **No CRUD or reserved-argument collisions**: no `operations` key may collide with `create`, `get`, `list`, `update`, or `remove`, and no operation argument may collide with reserved call arguments (`id`, `parts`, `connection`, `caller`, `token`, `ctx`, `immutableIds`, `changes`, `parent`, or `spec` unless `authorizeAt: "createdIn"`).
5. **Permission completeness**: every permission named in CRUD `requires`, operation `requires`, and operation `idArguments` must exist in the target resource type's `permissions`.
6. **ID safety and round-tripping**: `id` (and distinct `createdIn.id` / `listedIn.id` formats) must reject unsafe characters (`*`, `..`, `.`, `?`, `#`, `%`, `\`, whitespace, control characters, non-ASCII, empty segments) and round-trip `ofParts` and `parse` cleanly under `isSafeId`.

## Published `jive.resourceProvider` manifest

During `jive-resource-provider cicd build`, the CLI writes a serialized `jive.resourceProvider` block into
`dist/base/package.json`:

```json
{
  "jive": {
    "resourceProvider": {
      "kind": "observability",
      "exportName": "observability",
      "resourceTypes": [
        {
          "name": "monitor",
          "module": "monitors",
          "label": "Monitors",
          "description": "Monitors and alert checks",
          "permissions": ["read", "write"],
          "requires": {
            "create": "write",
            "get": "read",
            "list": "read",
            "update": "write",
            "remove": "write"
          },
          "spec": { "type": "object", "value": { "...": "..." } },
          "resource": { "type": "object", "value": { "...": "..." } },
          "changes": { "type": "object", "value": {} },
          "parent": { "type": "object", "value": {} },
          "idParts": ["project", "name"],
          "operations": []
        }
      ]
    }
  }
}
```

Consumers such as `@jive-sh/jive`, `jive-abstract-organization`, and `@jive-sh/app` can decode this block directly with
`ResourceProviderManifestSchema` from published npm metadata without executing package code.

## Developing

```sh
bun install
bun run jive:cicd:audit   # typecheck and run unit tests (including src/template/)
bun run jive:cicd:build   # build library, compile jive-resource-provider binary, and compile src/template/ into dist/base/template/
```

Run tests and builds on a local machine with `HOME` set to a scratch folder inside the package (`.scratch/` is
gitignored).
