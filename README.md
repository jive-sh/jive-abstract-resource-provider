# jive-abstract-resource-provider

The [Jive](https://github.com/jive-sh/jive) abstract that every resource provider package extends. A resource provider
(`jive-resource-provider-<kind>`, such as `jive-resource-provider-observability` or
`jive-resource-provider-object-store`) declares the resource types, ID formats, permissions, and custom operations for
one kind of external system, and `jive-connector-<system>` packages implement it. Its CLI is `jive-resource-provider`.

| Package | Role |
| --- | --- |
| `jive-abstract-resource-provider` | The shared provider DSL, wire validators, contract validator, published manifest schema, and `jive-resource-provider` CLI |
| `jive-resource-provider-<kind>` | One ecosystem resource provider interface (e.g. `jive-resource-provider-observability`), scaffolded with `jive create resource provider` |
| `jive-connector-<system>` | Implements one or more resource providers for a concrete system. The provider types support Convex components and Worker dispatch. |

## Creating a resource provider

```sh
jive create resource provider --kind observability
```

`jive create resource provider` renders `src/template/` into `packages/jive-resource-provider-<kind>` with the six
plan-driven `jive:cicd:*` scripts (`jive:cicd:build:plan`, `jive:cicd:build`, `jive:cicd:audit`,
`jive:cicd:deploy:plan`, `jive:cicd:upload-artifacts`, `jive:cicd:deploy`) pointing at `jive-resource-provider`, a
starter `defineResourceProvider` definition, and unit tests. Migrated packages omit `jive.cicd` and
`jive:cicd:get-config`. The new package passes its own audit.

## Public TypeScript API

The main entry (`src/index.ts`) is pure TypeScript + Convex validators + Effect `Schema` with no CLI, Bun, or Node
imports, so Convex components (`jive-connector-<system>`), `jive-abstract-connector`, and browser apps (`@jive-sh/app`)
can import it directly.

- **Provider DSL**: `defineResourceProvider` (and alias `defineProvider`), `defineResourceType`, `OPERATION_DEFAULTS`, `SETUP_DEFAULTS`, `getResourceType`, `isValidEventName`, `operationExecutionOf`, `isWatchableOperation`, `setupArgValidators`
- **ID formats**: `segmentedId`, `segmentedIdWithExample`, `isSafeId`, `getSegmentedIdMetadata`, `getSegmentedIdExample`, and types `IdFormat`, `IdPart`, `ParsedId`, `SegmentedIdInput`, `SegmentedIdMetadata`
- **Contract types**: `ResourceProviderDefinition` (and alias `ProviderDefinition`), `ResourceTypeDefinition`, `PermissionCapabilities`, `EventDefinition`, `EventNamesOf`, `EventPayloadOf`, `ResourceEvent`, `SetupDefinition`, `SetupResourceArgument`, `SetupArgs`, `ResourceRef`, `ResourceRefOf`, `OperationDefinition`, `OperationExecution`, `OperationArgs`, `Shape`, `ResourceOperations`, `ConnectionOperations`, `WorkerInvocation`, `ResourceTypeApi`, `ConnectionApi`, `ProviderComponentApi`, `ConnectorComponentApi`, `ComponentName`, `TypesOf`, `ResourceTypeRef`
- **Shared wire validators**: `connection`, `grant`, `job`, `resourceTypeRef`, `resourceRef`, `resourceRefOf`, `resourceEventValidator`, `eventSchemaValidator`, `serializedEvent`, `systemRequest`, `credentialRequest`, `exportedConnection`, `importedConnection`, `missing`, `refused`, `personNeeded`, `passkeyApproval`, `connected`, `issued`, `unavailable`, `disconnected`, `ensuredOf`, `listedOf`
- **Manifest & validation**: `RESOURCE_PROVIDER_MANIFEST_KEY`, `RESOURCE_PROVIDER_PACKAGE_PREFIX`, `STANDARD_CRUD_ACTIONS`, `SETUP_ACTION`, `RESERVED_OPERATION_ARGUMENTS`, `KindSchema`, `OperationExecutionSchema`, `IdentifierSchema`, `ArgumentNameSchema`, `ResourceTypeNameSchema`, `EventNameSchema`, `isValidArgumentName`, `isValidResourceTypeName`, `isValidEventName`, `ResourceProviderManifestSchema`, `SerializedResourceTypeSchema`, `SerializedSetupSchema`, `SerializedResourceArgumentSchema`, `SerializedOperationSchema`, `SerializedIdArgumentSchema`, `SerializedEventSchema`, `SerializedValidatorSchema`, `SerializedObjectFieldSchema`, `serializeValidator`, `serializeSetup`, `serializeEvent`, `serializeEvents`, `validateResourceProvider`, `extractResourceProviderManifest`, `expectedKindForPackageName`

```ts
import { v } from "convex/values";
import {
  defineResourceProvider,
  defineResourceType,
  OPERATION_DEFAULTS,
  segmentedId,
  type ComponentName,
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
        readId: monitorId.fromParts,
        write: (_spec, { parts }) => ({ project: parts.project, name: parts.name }),
      },
      listedIn: "everything",
      idAfterChanges: () => "unchanged",
      permissions: ["read", "write"],
      requires: { create: "write", get: "read", list: "read", update: "write", remove: "write" },
      operations: {
        mute: { ...OPERATION_DEFAULTS, args: { until: v.number() }, returns: v.object({ status: v.literal("muted") }), requires: "write" },
      },
    }),
  },
});

export type ObservabilityComponentApi<Name extends ComponentName = ComponentName> = ProviderComponentApi<typeof observability, Name>;
```

### Invoking the same operation on Convex and Workers

For the monitor above, Convex uses the module name `monitors`. A Worker uses the resource key `monitor`.
Both derive the argument `until` and the result `{ status: "muted" }` from the same declaration.

```ts
import type { GenericActionCtx, GenericDataModel } from "convex/server";
import { Option } from "effect";
import type { ComponentName, ConnectorComponentApi, WorkerInvocation } from "jive-abstract-resource-provider";

type Providers = readonly [typeof observability];

function muteInConvex(ctx: GenericActionCtx<GenericDataModel>, api: ConnectorComponentApi<Providers, "alerts">) {
  return ctx.runAction(api.monitors.mute, {
    connection: "alerts-1", organization: "acme", id: "ops/cpu", until: 1800000000000,
  });
}

// Use the dispatcher, authenticated context and mapping from the connector gateway.
type Dispatcher = typeof dispatcher;
type Worker = ConnectorComponentApi<Providers, ComponentName, Dispatcher>;
type Mute = Extract<WorkerInvocation<Providers, Dispatcher>, { target: { resourceType: "monitor"; operation: "mute" } }>;
type ValidatedMuteOutcome = Mute["outcome"];

const worker: Worker = dispatcher;
if (Option.isSome(context.connection)) {
  const target = { kind: "resource", resourceType: "monitor", operation: "mute" } as const;
  const outcome = await worker.dispatch(
    { ...context, connection: context.connection, target },
    { id: "ops/cpu", until: 1800000000000 },
    mapping,
  );
  // On success, validate outcome.result against observability.resourceTypes.monitor.operations.mute.returns.
}
```

`ResourceOperations<Type>` and `ConnectionOperations` describe each operation's bound `args`, `result`, `execution`
and `watchable` metadata. `ResourceTypeApi` and `ConnectionApi` project these into internal Convex references.
`ProviderComponentApi` takes one provider and `ConnectorComponentApi` takes a tuple of providers. Both default to
Convex and accept the mount name as their second argument. Pass `ComponentName` for the mount and the dispatcher's
type as the third argument for a Worker. Execution and watchability describe the declaration. Worker dispatch
does not start a Convex transaction or subscription.

The Worker projection covers CRUD, `resolve`, declared `setup`, custom operations and `connection.issue`.
The gateway supplies the organization UUID in the context and the organization slug in the mapping. Supply the
connection in the context or in the arguments. If both specify a connection, the dispatcher checks that they agree.
For `connection.issue`, the operation arguments are `grant` and `job`.

`WorkerInvocation` pairs each target with its three dispatch parameters and the outcome after validation.
Raw dispatch keeps the gateway's return type. A successful result is `unknown` until validated. A refusal has
its own `refused` outcome. The `failed` outcome and side effects retain their gateway types.

The connector owns discovery. Worker `connection.types` returns `resourceType`, `label` and `description`
alongside `provider` and `permissions`. Convex `connection.types` returns `provider`, `type` and `permissions`.
Use the connector's own API for discovery and other connector-specific calls.

### Operation execution kinds (`execution` and `watchable`)

By default, a custom operation in `operations` executes as a Convex `action` (matching external-API connectors that unwrap a sealed credential and issue HTTPS requests). Convex-native resource providers such as `workpool` can declare `execution` and `watchable` on an `OperationDefinition` so connectors compile the operation directly as a Convex `mutation` or `query`:

```ts
operations: {
  heartbeat: {
    ...OPERATION_DEFAULTS,
    execution: "mutation",
    args: { maxConcurrent: v.number() },
    returns: v.object({ status: v.literal("ok") }),
    requires: "execute",
  },
  watch: {
    ...OPERATION_DEFAULTS,
    execution: "query",
    watchable: true,
    args: { limit: v.optional(v.number()) },
    returns: v.array(v.object({ taskId: v.string() })),
    requires: "execute",
  },
}
```

- `execution`: `"action" | "mutation" | "query"`. When omitted, defaults to `"action"` so all existing providers remain 100% compatible. `ProviderComponentApi` and `ConnectorComponentApi` derive the matching Convex `FunctionReference` kind (`"action"`, `"mutation"`, or `"query"`) from `execution`.
- `watchable`: `boolean`. Defaults to `false`. Allowed **only** when `execution` is `"query"` — setting `watchable` on an `"action"`, `"mutation"`, or omitted-`execution` operation is rejected by TypeScript, at definition time in `defineResourceType`, and during contract validation (`validateResourceProvider` / `jive-resource-provider cicd build`).
- In the published `jive.resourceProvider` manifest, `execution` is emitted only when non-default (`"mutation"` or `"query"`), and `watchable` is emitted only when `true`. Decoded via `ResourceProviderManifestSchema`, both fields are `Option` values (`Option.none()` for defaults).

### Organization authorization and resource IDs

The organization authenticates the caller and checks permission before invoking a connector. For Convex, it passes
`connection` and `organization` in the arguments. For Workers, the gateway supplies the trusted context and mapping
described above. The connector checks that the organization can use the connection, that the resource type is enabled
and that the target is within reach. Calls carry no `caller` argument, and `ConnectionApi` has no `allow` mutation.

Every resource type exposes `resolve({ connection, organization, name })`. For example, the organization can resolve
`"acme/site"` and use the returned `immutableId` as `id` in `get({ connection, organization, id })`. The possible
results are `{ status: "resolved", immutableId }`, `{ status: "not_found" }` and `{ status: "refused", reason }`.

For a job credential, the organization calls `connection.issue({ connection, organization, grant, job })` with one
authorized grant containing `resourceType`, `instance` and `permission`.

### Permissions pinned to an immutable ID (`pinnedPermissions`)

The organization binds the permissions listed in `pinnedPermissions` to a resource's immutable ID. If another
resource later takes the same name, it does not inherit those permissions.

```ts
repository: defineResourceType({
  // ...standard fields...
  permissions: ["read", "provision", "administer", "write-source"],
  pinnedPermissions: ["write-source"],
  operations: { commitSource: { ...OPERATION_DEFAULTS, requires: "write-source" /* ... */ } },
}),
```

- `pinnedPermissions` names only the type's own `permissions`, each once; the build refuses any other list. A type that leaves
  it out pins none, and `defineResourceType` gives it `[]`.
- It isn't part of the published `jive.resourceProvider` manifest.

### Permission capabilities (`permissionCapabilities`)

A resource type may declare canonical plain-English bulleted capabilities enabled by each permission (0.16.0), so
resource providers—rather than individual connectors or the app—own what each permission allows on that resource type:

```ts
package: defineResourceType({
  // ...standard fields...
  permissions: ["publish", "administer"],
  permissionCapabilities: {
    publish: ["Create new packages", "Register initial GitHub Actions trusted publishers"],
    administer: ["Update trusted publishers or visibility on existing packages", "Unpublish packages"],
  },
  requires: { create: "publish", get: "publish", list: "publish", update: "administer", remove: "administer" },
  operations: {},
}),
```

- `permissionCapabilities` is optional on `defineResourceType`: omitting it defaults `permissionCapabilities` to `{}`
  for backward compatibility with pre-0.16.0 providers and omits `"permissionCapabilities"` from the published
  `jive.resourceProvider` JSON (`Option.none()` when decoded).
- When provided, TypeScript and contract validation enforce complete coverage: every declared permission must have a
  non-empty array of non-blank capability strings, and unknown or reserved Object prototype keys are rejected.

### Typed resource events (`events`)

A resource type may declare typed `events` (0.14.0) that connectors can emit for instances of that resource type (for
example, `git-host.repository` declaring `"pull_request.opened"` and `"pull_request.synchronize"`). Event names are
non-empty dot-separated alphanumeric/underscore/hyphen segments (no whitespace or Object prototype keys), and each
event declares a non-empty `description` and a Convex `v.object(...)` `payload` validator:

```ts
repository: defineResourceType({
  // ...standard fields...
  operations: {},
  events: {
    "pull_request.opened": {
      description: "A pull request was opened",
      payload: v.object({ number: v.number(), title: v.string(), headSha: v.string() }),
    },
    "pull_request.synchronize": {
      description: "New commits were pushed to a pull request",
      payload: v.object({ number: v.number(), beforeSha: v.string(), afterSha: v.string() }),
    },
  },
}),
```

- `events` is optional on `defineResourceType`: omitting it defaults `events` to `{}` (preserving 100% backward
  compatibility), gives `EventNamesOf<Type>` the type `never`, and omits `"events"` from the published
  `jive.resourceProvider` JSON.
- `EventNamesOf<Type>` and `EventPayloadOf<Type, EventName>` extract event name unions and inferred payload types.
- `ResourceEvent` and `resourceEventValidator` define the canonical emitted event envelope (`provider`, `resourceType`,
  `instance`, `eventType`, `eventId`, `occurredAt`, `payload`); `eventSchemaValidator` (`serializedEvent`) and
  `serializeEvent` / `serializeEvents` support `connection.schema` and manifest serialization.

### Cross-resource `setup` operations

A resource type may declare an optional `setup` contract for idempotent organization-deploy setup that accepts linked
generic resource references across providers (for example, `package-registry.package` accepting a `git-host.repository`
reference to create the package and register trusted publishing). Spread `SETUP_DEFAULTS` first when `authorizeOn` is
`"resource"` and no extra `args` are needed:

```ts
import { v } from "convex/values";
import { defineResourceType, ensuredOf, SETUP_DEFAULTS } from "jive-abstract-resource-provider";

const packageResource = v.object({ id: v.string(), name: v.string() });

// Inside defineResourceProvider({ kind: "package-registry", resourceTypes: { package: ... } })
defineResourceType({
  // ...standard fields (module, label, description, spec, resource, changes, parent, id, createdIn, listedIn, idAfterChanges, permissions, requires)...
  setup: {
    ...SETUP_DEFAULTS,
    requires: "publish",
    resourceArguments: [
      { argument: "repository", provider: "git-host", resourceType: "repository", optional: false },
    ],
    args: {
      workflowFile: v.optional(v.string()),
      environment: v.optional(v.string()),
    },
    returns: ensuredOf(packageResource),
  },
  operations: {},
});
```

- `setup` is optional on `defineResourceType`: omitting it yields `setup: Option.none()` on `ResourceTypeDefinition`, keeps
  `ResourceTypeApi` unchanged (no `setup` action), and omits `"setup"` in the published `jive.resourceProvider` JSON.
- Each entry in `resourceArguments` adds a typed `ResourceRef` / `resourceRefOf(provider, resourceType)` argument (`{ provider,
  resourceType, id, system?, parts?, immutableId? }`, wrapped in `v.optional(...)` when `optional: true`) to
  `ResourceTypeApi["setup"]` and `setupArgValidators(setup)`. Optional `immutableId` carries the linked resource's
  lasting system-assigned ID (where the system provides one, such as GitHub's numeric repository ID) so cross-resource
  `setup` actions can bind ownership without relying only on mutable names.
- `extractResourceProviderManifest` serializes `setup` into `jive.resourceProvider.resourceTypes[*].setup` (and
  `serializeSetup` produces the same decoded `SerializedSetup` for `jive-abstract-connector`'s `connection.schema`) so
  `jive-abstract-organization` can validate wired resource pairs and invoke `setup` generically on deploy.

**What may be absent is an [`Option`](https://effect.website/docs/data-types/option/)**, never `null` or `undefined`:

| Function | Answers |
| --- | --- |
| `IdFormat`'s `parseId` and `fromParts` | The parsed id, or none: a refusal, since the system allows no such name |
| `createdIn.readId` | The id `create` is decided on, or none when the spec names no such place. `() => Option.none()` for a type no connector creates |
| `listedIn` | `"everything"`, or an `id`, `readId` and `write` like `createdIn`'s, whose `readId` answers none when the parent names no such place |
| `idAfterChanges` | `"unchanged"`, or the id the changes give the resource, or none when the system allows no such id. None refuses the update, so a rename answers `fromParts` as it is, never `"unchanged"` for a name it couldn't read |
| `getResourceType`, `getSegmentedIdMetadata` | What was asked for, or none |

`write` and `idAfterChanges` get the parts of the ids by name (`parts.project`), typed from the formats in `id`, so a part the
format doesn't have fails to compile.

Convex arguments and results use `null` and missing fields for optional values. Validators keep `v.null()` and
`v.optional(…)`. Convert a field to an `Option` where you read it, for example with `Option.fromUndefinedOr(changes.name)`.

## Package manifest rules

An extending package's source `package.json` follows `jive-abstract-library`'s manifest shape with three additions:

1. `"convex"` must be declared in `peerDependencies` so connectors and consumers share one Convex copy.
2. Package naming determines the required `provider.kind`:
   - Ecosystem packages must be named `jive-resource-provider-<kind>` (lowercase kebab-case `<kind>`), and `provider.kind` must equal `<kind>`.
   - Org-scoped packages must either be named `@<org>/resource-provider-<kind>` or declare `"jive": { ..., "provider": { "kind": "<kind>" } }`.
3. `jive.resourceProvider` is reserved for the build output and must not be set in a source `package.json`.

## The `jive-resource-provider` CLI

Extending packages wire their plan-driven scripts to `jive-resource-provider` (and omit `jive.cicd` and `jive:cicd:get-config` from `package.json`):

- `jive-resource-provider cicd build-plan`: validates `package.json` against the resource-provider schema and delegates to `jive-library cicd build-plan`, printing a `BuildPlan` JSON on stdout.
- `jive-resource-provider cicd build`: validates `package.json` and `jive.library.copy` via `buildPackageManifest` (writing Draft-07 `package.schema.json` and setting `"$schema": "./package.schema.json"`), runs `jive-library cicd build`, restores the resource-provider `package.schema.json`, loads `dist/base/dist/index.js`, runs full contract validation, and writes `jive.resourceProvider` into `dist/base/package.json` (recording `build:provider-manifest` when `JIVE_CI_STEP_TIMINGS_FILE` is set). If validation fails, `dist/base` is removed and the build exits nonzero.
- `jive-resource-provider cicd audit`: built on `jive-abstract-library`'s `defineAuditCommand` (supporting `--all` / `JIVE_AUDIT_FULL=1`). Validates `package.json`, `jive.library.copy`, `"$schema": "./package.schema.json"`, and `package.schema.json` freshness via `auditPackageManifest` (recording `audit:manifest`, failing with instructions to run `bun run jive:cicd:build` or `bun run dev` if missing or out of date), delegates core checks to [jive-abstract-library's audit](#what-the-audit-needs), and runs the scoped `validate-provider` `AuditPhase` (re-validating the built provider contract and `dist/base/package.json`'s `jive.resourceProvider`, recording `audit:validate-provider`) whenever `package.json` or non-test `src/` files are affected or on a full audit.
- `jive-resource-provider cicd deploy-plan`: validates `package.json` against the resource-provider schema and delegates to `jive-library cicd deploy-plan` (emitting a `UnifiedDeployPlan` in plan mode, or the legacy per-environment `DeployPlan` when `JIVE_DEPLOY_ENVIRONMENT` is set).
- `jive-resource-provider cicd upload-artifacts`: delegates to `jive-library cicd upload-artifacts`.
- `jive-resource-provider cicd deploy`: verifies `jive.resourceProvider` in `dist/base/package.json` and delegates to `jive-library cicd deploy`.
- `jive-resource-provider cicd get-config`: transitional legacy fallback for unmigrated resource providers using `jive.cicd`; validates `package.json` against the resource-provider schema and delegates to `jive-library cicd get-config`.
- `jive-resource-provider validate`: validates the source manifest, built provider export, and `dist/base/package.json`'s `jive.resourceProvider` block.
- `jive-resource-provider dev`: watches the package and keeps `package.schema.json` up to date while editing.

Every hook runs the `jive-library` of the `jive-abstract-library` this package depends on, found from this package's own
folder, whatever version the provider installs and whatever is on `PATH`. So every provider is checked by the same rules, and a
provider needs no dependency on `jive-abstract-library`.

### What the audit needs

[jive-abstract-library's audit](https://github.com/jive-sh/jive-abstract-library#the-six-hooks) type-checks the provider, runs
its tests, runs the [lint](https://github.com/jive-sh/jive-abstract-library#the-shared-lint-and-format-settings) that bans
`null`, `undefined` and every optional form, and checks the formatting. It needs:

- **a `tsconfig.json` that extends this package's**, `{ "extends": "jive-abstract-resource-provider/tsconfig.json" }`: the strict
  settings of jive-abstract-library, which a provider can't always reach by itself. One with code outside `src` names every
  folder: `"include": ["src", "test", "client"]`. In a Bun workspace, which installs packages as links, it also sets
  `"compilerOptions": { "preserveSymlinks": false }`.
- **code formatted with the library's settings.** The audit names each file that isn't, and prints the command that formats
  them.

The template is set up this way.

## Contract validation

Both `build` and `audit` load the built main entry and fail on any violation of:

1. **Single export (or unique strict-superset variant)**: `src/index.ts` must export at least one `ResourceProviderDefinition`, and every exported `ResourceProviderDefinition` must pass full contract validation under a valid non-reserved JavaScript identifier and match the package's required `kind`. Packages normally export one provider; multiple exports are allowed only when one unique strict-superset export's `resourceTypes` keys strictly include every other export's keys and all overlapping serialized `resourceTypes` match identically (for example, a base `backendHost` `{ server }` alongside `backendHostWithDeployments` `{ server, deployment }`), in which case `jive.resourceProvider` is emitted from that superset export. Disjoint exports, identical-key duplicates, conflicting overlapping definitions, and differing `kind` values fail validation.
2. **Name and kind alignment**: `provider.kind` must be lowercase kebab-case and match the package name (`jive-resource-provider-<kind>` or org-scoped name / `jive.provider.kind`).
3. **Valid resource type names and unique modules**. A `resourceTypes` key can be a JavaScript identifier (including keywords like `"package"`) or a lowercase kebab-case name starting with a letter, like `"generative-inference"`. Use the exact key in `setup.resourceArguments` and operation `idArguments`. The names `__proto__`, `constructor` and `prototype` are reserved. Each `module` and custom operation name must be a non-reserved JavaScript identifier. Module names must be unique and cannot be `"connection"`.
4. **Reserved actions and arguments**. Custom operations cannot use the names `create`, `get`, `list`, `update`, `remove`, `resolve` or `setup`. Operation and setup arguments cannot use `id`, `parts`, `connection`, `organization`, `caller`, `token`, `ctx`, `immutableIds`, `maybeImmutableIds`, `changes`, `parent`, `__proto__`, `constructor` or `prototype`. An operation or setup may use `spec` in `args` only with `authorizeOn: "createdIn"`. A linked resource argument cannot use `spec`. Setup argument names must be unique across `args` and `resourceArguments`. Each operation declares what its `id` names in `authorizeOn` and lists other IDs in `idArguments`. The defaults are `"resource"` and an empty list. Each setup contract declares `authorizeOn`, `resourceArguments`, `args`, `requires` and a `returns` validator. Validation rejects unknown fields so an old name such as `authorizeAt` cannot silently leave the default in place.
5. **Permission completeness and cross-resource references**: every permission named in CRUD `requires`, `setup.requires`, operation `requires`, operation `idArguments`, and `pinnedPermissions` must exist in the target resource type's `permissions`. When a resource type declares non-empty `permissionCapabilities`, every key must be a declared permission (no unknown or prototype keys), every declared permission must be covered, and each entry must be a non-empty array of non-blank strings. Every `setup.resourceArguments` entry must reference a valid lowercase kebab-case `provider` kind and a valid `resourceType` key.
6. **ID safety and round-tripping**: `id` (and distinct `createdIn.id` / `listedIn.id` formats) must reject unsafe characters (`*`, `..`, `.`, `?`, `#`, `%`, `\`, whitespace, control characters, non-ASCII, empty segments) and round-trip `fromParts` and `parseId` cleanly under `isSafeId`. A `segmentedId` is checked with each of those in place of each of its parts, on an id made of samples that fit its patterns. A part no sample fits, such as one with a fixed prefix, fails the build by name, since nothing would show what it lets through: define that id with `segmentedIdWithExample({ parts, ignoresCase, reach, example })`, whose `example` gives a valid text for each part.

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
          "operations": [
            {
              "name": "mute",
              "requires": "write",
              "idArguments": [],
              "args": { "until": { "fieldType": { "type": "number" }, "optional": false } },
              "returns": { "type": "object", "value": { "...": "..." } }
            }
          ]
        }
      ]
    }
  }
}
```

Consumers such as `@jive-sh/jive`, `jive-abstract-organization`, and `@jive-sh/app` can decode this block directly with
`ResourceProviderManifestSchema` from published npm metadata without executing package code. Seven keys are there only when they
are set: `permissionCapabilities` on a type declaring plain-English permission capabilities, `idParts` on a type whose id is a
`segmentedId`, `setup` on a type declaring a cross-resource `setup` contract, `events` on a type declaring one or more resource
events, `authorizeAt: "createdIn"` on a `setup` or operation whose `authorizeOn` is `"createdIn"`, `execution` on an operation
whose execution kind is `"mutation"` or `"query"`, and `watchable: true` on a watchable `"query"` operation. Decoded, each is an
`Option`.
`validateResourceProvider` and `extractResourceProviderManifest` answer the decoded form, which
`Schema.encodeSync(ResourceProviderManifestSchema)` turns into the published JSON.

## Developing

```sh
bun install
bun run jive:cicd:audit   # type check, tests, lint and format check, src/template/ included
bun run jive:cicd:build   # build library, compile jive-resource-provider binary, and compile src/template/ into dist/base/template/
```

The package has itself as a dev dependency (`file:.`, a link to this folder), and a `main` that names its source, so that the
sample provider in `src/template/` finds it by name as an installed provider would. The build writes a `main` of its own.

`src/internal/cli/created-provider.test.ts` creates a provider from `src/template/` and runs the real audit in it.
`src/internal/cli/cicd.test.ts` runs every hook with a script in place of `jive-library`.
A new version of this package changes the sample's `package.json` too, which names it; a test compares them.

Run tests and builds on a local machine with `HOME` set to a scratch folder inside the package (`.scratch/` is
gitignored).
