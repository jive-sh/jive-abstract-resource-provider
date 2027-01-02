import { describe, expect, test } from "bun:test";
import { v } from "convex/values";
import { Array as Arr, Option, Result, Schema } from "effect";
import { resourceProvider as sampleProvider } from "../../template/src/index";
import samplePackageJson from "../../template/package.json";
import { segmentedId, segmentedIdWithExample, type IdFormat } from "./ids";
import { defineResourceProvider, defineResourceType, OPERATION_DEFAULTS, SETUP_DEFAULTS } from "./provider";
import {
  ArgumentNameSchema,
  EventNameSchema,
  expectedKindForPackageName,
  extractResourceProviderManifest,
  isValidArgumentName,
  isValidEventName,
  isValidResourceTypeName,
  OperationExecutionSchema,
  ResourceProviderManifestSchema,
  ResourceTypeNameSchema,
  SerializedEventSchema,
  SerializedIdArgumentSchema,
  SerializedOperationSchema,
  SerializedResourceArgumentSchema,
  SerializedResourceTypeSchema,
  SerializedSetupSchema,
  serializeEvent,
  serializeEvents,
  serializeSetup,
  validateResourceProvider,
} from "./resource-provider-manifest";
import { ensuredOf } from "./validators";

const monitorId = segmentedId({
  parts: [
    { name: "project", allowed: /^[a-z0-9-]+$/ },
    { name: "monitor", allowed: /^[a-z0-9._-]+$/ },
  ],
  ignoresCase: false,
  reach: "project",
});

const projectId = segmentedId({
  parts: [{ name: "project", allowed: /^[a-z0-9-]+$/ }],
  ignoresCase: false,
  reach: "project",
});

const makeValidObservabilityProvider = () =>
  defineResourceProvider({
    kind: "observability",
    resourceTypes: {
      project: defineResourceType({
        module: "projects",
        label: "Projects",
        description: "Observability projects",
        spec: v.object({ project: v.string() }),
        resource: v.object({ id: v.string(), project: v.string() }),
        changes: v.object({}),
        parent: v.object({}),
        id: projectId,
        createdIn: { id: projectId, readId: projectId.fromParts, write: (_s, { parts }) => ({ project: parts.project }) },
        listedIn: "everything",
        idAfterChanges: () => "unchanged",
        permissions: ["read"],
        requires: { create: "read", get: "read", list: "read", update: "read", remove: "read" },
        operations: {},
      }),
      monitor: defineResourceType({
        module: "monitors",
        label: "Monitors",
        description: "Alert monitors and checks",
        spec: v.object({ project: v.string(), monitor: v.string() }),
        resource: v.object({ id: v.string(), project: v.string(), monitor: v.string() }),
        changes: v.object({ threshold: v.optional(v.number()) }),
        parent: v.object({ project: v.string() }),
        id: monitorId,
        createdIn: {
          id: projectId,
          readId: ({ project }) => projectId.fromParts({ project }),
          write: (spec, { parts }) => ({ ...spec, project: parts.project }),
        },
        listedIn: { id: projectId, readId: ({ project }) => projectId.fromParts({ project }), write: (_p, { parts }) => ({ project: parts.project }) },
        idAfterChanges: () => "unchanged",
        permissions: ["read", "write", "acknowledge"],
        requires: { create: "write", get: "read", list: "read", update: "write", remove: "write" },
        operations: {
          previewCreate: {
            authorizeOn: "createdIn",
            requires: "write",
            args: { spec: v.object({ name: v.string() }), sourceProject: v.optional(v.string()) },
            idArguments: [{ argument: "sourceProject", resourceType: "project", permission: "read" }],
            returns: v.object({ ok: v.boolean() }),
          },
          mute: {
            ...OPERATION_DEFAULTS,
            requires: "acknowledge",
            args: { minutes: v.number() },
            returns: v.object({ mutedUntil: v.number() }),
          },
        },
      }),
    },
  });

/** What a package named after `kind` publishes when its main entry exports `entry`, or what is wrong with it. */
const extract = (entry: Readonly<Record<string, unknown>>, kind = "observability") =>
  extractResourceProviderManifest({ packageName: `jive-resource-provider-${kind}`, maybeConfiguredKind: Option.none(), entry });

/** The JSON `jive.resourceProvider` holds for a manifest. */
const published = Schema.encodeSync(ResourceProviderManifestSchema);
const isDecodable = (json: unknown): boolean =>
  Result.isSuccess(Schema.decodeUnknownResult(ResourceProviderManifestSchema, { onExcessProperty: "error" })(json));

describe("expectedKindForPackageName", () => {
  test.each([
    { label: "ecosystem package", packageName: "jive-resource-provider-observability", maybeConfiguredKind: Option.none(), kind: "observability" },
    { label: "ecosystem multi-word kind", packageName: "jive-resource-provider-object-store", maybeConfiguredKind: Option.none(), kind: "object-store" },
    { label: "ecosystem package configured alike", packageName: "jive-resource-provider-a", maybeConfiguredKind: Option.some("a"), kind: "a" },
    { label: "org-scoped conventional name", packageName: "@acme/resource-provider-billing", maybeConfiguredKind: Option.none(), kind: "billing" },
    { label: "org-scoped with explicit kind", packageName: "@acme/billing-provider", maybeConfiguredKind: Option.some("billing"), kind: "billing" },
  ])("$label", ({ packageName, maybeConfiguredKind, kind }) => {
    expect(expectedKindForPackageName({ packageName, maybeConfiguredKind })).toEqual(Result.succeed(kind));
  });

  test.each([
    {
      label: "old abstract prefix",
      packageName: "jive-abstract-resource-provider-object-store",
      maybeConfiguredKind: Option.none(),
      problem:
        'resource provider package "jive-abstract-resource-provider-object-store" must be named "jive-resource-provider-<kind>" (or be org-scoped as "@<org>/resource-provider-<kind>")',
    },
    {
      label: "invalid kind suffix",
      packageName: "jive-resource-provider-Bad",
      maybeConfiguredKind: Option.none(),
      problem: 'resource provider package "jive-resource-provider-Bad" has invalid kind suffix "Bad": must be lowercase kebab-case',
    },
    {
      label: "ecosystem package configured otherwise",
      packageName: "jive-resource-provider-observability",
      maybeConfiguredKind: Option.some("billing"),
      problem: 'jive.provider.kind ("billing") disagrees with package name "jive-resource-provider-observability" (expected "observability")',
    },
    {
      label: "scoped without convention or configured kind",
      packageName: "@acme/billing-provider",
      maybeConfiguredKind: Option.none(),
      problem:
        'scoped resource provider package "@acme/billing-provider" must be named "@<org>/resource-provider-<kind>" (with lowercase kebab-case <kind>) or configure jive.provider.kind in package.json',
    },
    {
      label: "configured kind that is no kind",
      packageName: "@acme/billing-provider",
      maybeConfiguredKind: Option.some("Bad Kind"),
      problem: 'configured provider kind "Bad Kind" must be lowercase kebab-case (e.g. "observability" or "object-store")',
    },
  ])("refuses $label", ({ packageName, maybeConfiguredKind, problem }) => {
    expect(expectedKindForPackageName({ packageName, maybeConfiguredKind })).toEqual(Result.fail(problem));
  });
});

describe("extractResourceProviderManifest & validateResourceProvider", () => {
  test("extracts a multi-resource provider with operations and idArguments", () => {
    const manifest = Result.getOrThrow(extract({ observability: makeValidObservabilityProvider(), helper: () => 42 }));
    expect(manifest).toMatchObject({
      kind: "observability",
      exportName: "observability",
      resourceTypes: [
        { name: "project", module: "projects", operations: [] },
        {
          name: "monitor",
          module: "monitors",
          operations: [
            { name: "previewCreate", requires: "write", idArguments: [{ argument: "sourceProject", resourceType: "project", permission: "read" }] },
            { name: "mute", requires: "acknowledge", idArguments: [] },
          ],
        },
      ],
    });
    expect(manifest.resourceTypes.map(({ idParts }) => idParts)).toEqual([Option.some(["project"]), Option.some(["project", "monitor"])]);
    expect(manifest.resourceTypes.flatMap(({ operations }) => operations.map(({ authorizeAt }) => authorizeAt))).toEqual([
      Option.some("createdIn"),
      Option.none(),
    ]);
  });

  test("is published with authorizeAt and idParts only where they are set, and read back the same", () => {
    const ownFormat: IdFormat<"name"> = { parseId: () => Option.none(), fromParts: () => Option.none() };
    const { project, monitor } = makeValidObservabilityProvider().resourceTypes;
    const manifest = Result.getOrThrow(
      extract({ observability: { kind: "observability", resourceTypes: { project: { ...project, id: ownFormat }, monitor } } }),
    );
    const json = published(manifest);
    expect(json.resourceTypes.map((type) => "idParts" in type)).toEqual([false, true]);
    expect(json.resourceTypes.flatMap(({ operations }) => operations.map((operation) => "authorizeAt" in operation))).toEqual([true, false]);
    expect(JSON.stringify(json)).toContain('"requires":"write","authorizeAt":"createdIn","idArguments":[{');
    expect(Schema.decodeUnknownSync(Schema.fromJsonString(ResourceProviderManifestSchema))(JSON.stringify(json))).toEqual(manifest);
  });

  test("validates the sample package in src/template/", () => {
    const result = extractResourceProviderManifest({
      packageName: samplePackageJson.name,
      maybeConfiguredKind: Option.none(),
      entry: { resourceProvider: sampleProvider },
    });
    expect(result).toMatchObject({ success: { kind: "example-provider", exportName: "resourceProvider" } });
  });

  test("fails when no provider is exported", () => {
    expect(extract({ helper: 123, list: [] })).toEqual(
      Result.fail(["The main entry exports no ResourceProviderDefinition: export your provider (created with defineResourceProvider) from src/index.ts"]),
    );
  });

  const provider = makeValidObservabilityProvider();
  const { project, monitor } = provider.resourceTypes;
  const withProject = (change: Readonly<Record<string, unknown>>) => ({ kind: "observability", resourceTypes: { project: { ...project, ...change } } });
  const withOperation = (change: Readonly<Record<string, unknown>>) =>
    withProject({ operations: { ping: { ...OPERATION_DEFAULTS, args: {}, returns: v.null(), requires: "read", ...change } } });
  const readProject = { resourceType: "project", permission: "read" };
  const P = "resourceTypes.project";

  test.each([
    {
      name: "a kind that isn't the package's",
      exported: { ...provider, kind: "billing" },
      problems: ['provider.kind is "billing", but package "jive-resource-provider-observability" requires kind "observability"'],
    },
    {
      name: "a kind that is no kind",
      exported: { ...provider, kind: "Bad" },
      problems: [
        'provider.kind "Bad" must be lowercase kebab-case (e.g. "observability" or "object-store")',
        'provider.kind is "Bad", but package "jive-resource-provider-observability" requires kind "observability"',
      ],
    },
    {
      name: "no resource type",
      exported: { ...provider, resourceTypes: {} },
      problems: ['provider "observability" must declare at least one resource type in resourceTypes'],
    },
    {
      name: "a resource type that is no object",
      exported: { ...provider, resourceTypes: { project: "projects" } },
      problems: [`${P} must be a ResourceTypeDefinition object`],
    },
    {
      name: "a module of two types",
      exported: { ...provider, resourceTypes: { project, monitor: { ...monitor, module: "projects" } } },
      problems: ['resourceTypes.monitor.module "projects" collides with resourceTypes.project.module'],
    },
    {
      name: "a module that is no identifier",
      exported: withProject({ module: "not-one" }),
      problems: [`${P}.module ("not-one") must be a valid non-reserved JavaScript identifier`],
    },
    {
      name: "a module that is a keyword",
      exported: withProject({ module: "package" }),
      problems: [`${P}.module ("package") must be a valid non-reserved JavaScript identifier`],
    },
    {
      name: "a module that isn't text",
      exported: withProject({ module: 5 }),
      problems: [`${P}.module (5) must be a valid non-reserved JavaScript identifier`],
    },
    {
      name: "the connection module",
      exported: withProject({ module: "connection" }),
      problems: [`${P}.module cannot be "connection", which is reserved by every connector`],
    },
    {
      name: "blank words",
      exported: withProject({ label: " ", description: 5 }),
      problems: [`${P}.label must be a non-empty string`, `${P}.description must be a non-empty string`],
    },
    {
      name: "shapes that are no required objects",
      exported: withProject({ spec: v.string(), resource: v.optional(v.object({})), changes: 5, parent: v.object({ size: v.literal(1n) }) }),
      problems: [
        `${P}.spec must be a required Convex v.object(...) validator`,
        `${P}.resource must be a required Convex v.object(...) validator`,
        `${P}.changes must be a required Convex v.object(...) validator`,
        `${P}.parent.size literal validator holds a non-JSON value (bigint)`,
      ],
    },
    {
      name: "places that are none",
      exported: withProject({ createdIn: "here", listedIn: "nowhere", idAfterChanges: "unchanged" }),
      problems: [
        `${P}.createdIn must be an object with id, readId, and write`,
        `${P}.listedIn must be "everything" or an object with id, readId, and write`,
        `${P}.idAfterChanges must be a function`,
      ],
    },
    {
      name: "places without their parts",
      exported: withProject({ createdIn: {}, listedIn: { id: project.id } }),
      problems: [
        `${P}.createdIn.id must be an IdFormat with parseId and fromParts functions`,
        `${P}.createdIn.readId must be a function`,
        `${P}.createdIn.write must be a function`,
        `${P}.listedIn.readId must be a function`,
        `${P}.listedIn.write must be a function`,
      ],
    },
    {
      name: "a definition written for 0.1",
      exported: withProject({ id: { parse: () => ({}), ofParts: () => ({}) } }),
      problems: [`${P}.id must be an IdFormat with parseId and fromParts functions`],
    },
    {
      name: "no permissions",
      exported: withProject({ permissions: [], requires: "read" }),
      problems: [`${P}.permissions must be a non-empty array of strings`, `${P}.requires must map create, get, list, update, and remove to permissions`],
    },
    {
      name: "permissions that are blank or listed twice",
      exported: withProject({ permissions: ["read", "read", " ", 5] }),
      problems: [
        `${P}.permissions lists "read" more than once`,
        `${P}.permissions contains an empty or non-string permission`,
        `${P}.permissions contains an empty or non-string permission`,
      ],
    },
    {
      name: "functions that need a permission it lacks, or none",
      exported: withProject({ requires: { create: "admin", get: "read", list: "", update: "read" } }),
      problems: [
        `${P}.requires.create names "admin", which is not in ${P}.permissions (read)`,
        `${P}.requires.list must be a permission name`,
        `${P}.requires.remove must be a permission name`,
      ],
    },
    {
      name: "pinned permissions it lacks, listed twice, or that are no list",
      exported: {
        ...provider,
        resourceTypes: { project: { ...project, pinnedPermissions: ["admin", "read", "read"] }, monitor: { ...monitor, pinnedPermissions: "read" } },
      },
      problems: [
        `${P}.pinnedPermissions names "admin", which is not in ${P}.permissions (read)`,
        `${P}.pinnedPermissions lists "read" more than once`,
        "resourceTypes.monitor.pinnedPermissions must be an array of permission names",
      ],
    },
    {
      name: "operations that are none",
      exported: withProject({ operations: [] }),
      problems: [`${P}.operations must be a record of OperationDefinition objects`],
    },
    {
      name: "an operation that is no object",
      exported: withProject({ operations: { ping: 5 } }),
      problems: [`${P}.operations.ping must be an OperationDefinition object`],
    },
    {
      name: "an operation named by a keyword",
      exported: withProject({ operations: { class: { ...OPERATION_DEFAULTS, args: {}, returns: v.null(), requires: "read" } } }),
      problems: [`${P}.operations.class name "class" must be a valid non-reserved JavaScript identifier`],
    },
    {
      name: "an operation that needs a permission its type lacks",
      exported: withOperation({ requires: "admin" }),
      problems: [`${P}.operations.ping.requires names "admin", which is not in ${P}.permissions (read)`],
    },
    {
      name: "an operation written for 0.1, whose grant would otherwise be checked on the resource",
      exported: withProject({ operations: { ping: { authorizeAt: "createdIn", idArguments: [], args: {}, returns: v.null(), requires: "read" } } }),
      problems: [
        `${P}.operations.ping.authorizeAt is no field of a definition, which has args, returns, requires, authorizeOn, idArguments, execution, watchable`,
        `${P}.operations.ping.authorizeOn must be "resource" or "createdIn"`,
      ],
    },
    {
      name: "an operation that spreads the defaults and says what its id names the old way, which compiles",
      exported: withOperation({ authorizeAt: "createdIn" }),
      problems: [
        `${P}.operations.ping.authorizeAt is no field of a definition, which has args, returns, requires, authorizeOn, idArguments, execution, watchable`,
      ],
    },
    {
      name: "an operation with an invalid execution kind",
      exported: withOperation({ execution: "http" }),
      problems: [`${P}.operations.ping.execution must be "action", "mutation", or "query"`],
    },
    {
      name: "an action operation setting watchable",
      exported: withOperation({ watchable: true }),
      problems: [`${P}.operations.ping.watchable is only allowed when ${P}.operations.ping.execution is "query"`],
    },
    {
      name: "an explicit action operation setting watchable",
      exported: withOperation({ execution: "action", watchable: true }),
      problems: [`${P}.operations.ping.watchable is only allowed when ${P}.operations.ping.execution is "query"`],
    },
    {
      name: "a mutation operation setting watchable",
      exported: withOperation({ execution: "mutation", watchable: true }),
      problems: [`${P}.operations.ping.watchable is only allowed when ${P}.operations.ping.execution is "query"`],
    },
    {
      name: "a mutation operation setting watchable false",
      exported: withOperation({ execution: "mutation", watchable: false }),
      problems: [`${P}.operations.ping.watchable is only allowed when ${P}.operations.ping.execution is "query"`],
    },
    {
      name: "a query operation with a non-boolean watchable",
      exported: withOperation({ execution: "query", watchable: "yes" }),
      problems: [`${P}.operations.ping.watchable must be a boolean`],
    },
    {
      name: "arguments every call has",
      exported: withOperation({ args: { id: v.string(), organization: v.string(), token: v.string(), spec: v.object({}), mine: v.string() } }),
      problems: ["id", "organization", "token", "spec"].map(
        (argument) => `${P}.operations.ping.args.${argument} collides with reserved call argument "${argument}"`,
      ),
    },
    {
      name: "arguments and an answer that are no validators",
      exported: withOperation({ args: { size: 5 }, returns: 5 }),
      problems: [`${P}.operations.ping.args.size is not a Convex validator`, `${P}.operations.ping.returns is not a Convex validator`],
    },
    {
      name: "arguments that are no record",
      exported: withOperation({ args: 5 }),
      problems: [`${P}.operations.ping.args must be a record of Convex validators`],
    },
    {
      name: "id arguments that are no list",
      exported: withOperation({ idArguments: "source" }),
      problems: [`${P}.operations.ping.idArguments must be an array`],
    },
    {
      name: "id arguments that name nothing, twice, or no permission",
      exported: withOperation({
        args: { source: v.string(), size: v.number(), target: v.string() },
        idArguments: [
          { argument: "source" },
          { argument: "source", ...readProject },
          { argument: "source", ...readProject },
          { argument: "size", ...readProject },
          { argument: "constructor", ...readProject },
          { argument: "target", resourceType: "missing", permission: "read" },
        ],
      }),
      problems: [
        `${P}.operations.ping.idArguments contains a malformed entry`,
        `${P}.operations.ping.idArguments declares "source" more than once`,
        `${P}.operations.ping.idArguments names "size", which is not a string validator in ${P}.operations.ping.args`,
        `${P}.operations.ping.idArguments names "constructor", which is not a string validator in ${P}.operations.ping.args`,
        `${P}.operations.ping.idArguments.target references unknown resourceType "missing"`,
      ],
    },
    {
      name: "an id argument whose type lacks the permission",
      exported: withOperation({ args: { source: v.string() }, idArguments: [{ argument: "source", resourceType: "project", permission: "delete" }] }),
      problems: [`${P}.operations.ping.idArguments.source requires "delete", which is not in ${P}.permissions`],
    },
  ])("refuses $name", ({ exported, problems }) => {
    expect(extract({ observability: exported })).toEqual(Result.fail(problems));
  });

  test.each(["create", "get", "list", "update", "remove"])("fails when an operation collides with CRUD action %s", (action) => {
    const colliding = withProject({ operations: { [action]: { ...OPERATION_DEFAULTS, args: {}, returns: v.null(), requires: "read" } } });
    expect(extract({ observability: colliding })).toEqual(Result.fail([`${P}.operations.${action} collides with standard CRUD action "${action}"`]));
  });

  test("a custom operation cannot replace the standard resolve action", () => {
    const colliding = withProject({ operations: { resolve: { ...OPERATION_DEFAULTS, args: {}, returns: v.null(), requires: "read" } } });
    expect(extract({ observability: colliding })).toEqual(Result.fail([`${P}.operations.resolve collides with standard action "resolve"`]));
  });

  test("a type that pins some of its permissions publishes what one that pins none does", () => {
    const pinning = { ...provider, resourceTypes: { project, monitor: { ...monitor, pinnedPermissions: ["write", "acknowledge"] } } };
    expect(extract({ observability: pinning })).toEqual(extract({ observability: provider }));
    expect(extract({ observability: pinning })).toHaveProperty("_tag", "Success");
  });

  test("an id argument may be of a type declared after the one that names it", () => {
    const linking = { ...OPERATION_DEFAULTS, args: { target: v.string() }, returns: v.null(), requires: "read" };
    const operations = { link: { ...linking, idArguments: [{ argument: "target", resourceType: "monitor", permission: "acknowledge" }] } };
    expect(extract({ observability: { ...provider, resourceTypes: { project: { ...project, operations }, monitor } } })).toHaveProperty("_tag", "Success");
  });

  describe("id formats", () => {
    const refused = (id: unknown) => Option.getOrThrow(Result.getFailure(extract({ observability: withProject({ id }) })));
    const accepting = (id: string) => Option.some({ id, reach: id, parts: { name: id } });

    test("one that accepts unsafe text is refused for each text it accepts", () => {
      const unsafe: IdFormat<"name"> = { parseId: accepting, fromParts: ({ name }) => accepting(name) };
      expect(refused(unsafe)).toContain(`${P}.id.parseId("../etc/passwd") accepted an unsafe id (returned "../etc/passwd")`);
      expect(refused(unsafe)).toContain(`${P}.id.parseId("*") accepted an unsafe id (returned "*")`);
    });

    test("one that throws is refused with what it threw", () => {
      const throwing: IdFormat<"name"> = {
        parseId: (text) => {
          throw new Error(`no ${JSON.stringify(text)}`);
        },
        fromParts: () => Option.none(),
      };
      expect(refused(throwing)).toContain(`${P}.id.parseId("a/..") threw instead of returning none: no "a/.."`);
    });

    test.each([
      { name: "no part", parts: [], reach: "name", problems: [`${P}.id segmentedId must declare at least one part`] },
      { name: "a part without a name", parts: [{ name: "", allowed: /^a$/ }], reach: "", problems: [`${P}.id segmentedId contains an empty part name`] },
      {
        name: "a reach that is none of its parts",
        parts: [{ name: "name", allowed: /^a$/ }],
        reach: "other",
        problems: [`${P}.id segmentedId reach "other" is not one of its parts (name)`],
      },
    ])("a segmentedId with $name is refused", ({ parts, reach, problems }) => {
      expect(refused(segmentedId({ parts, ignoresCase: false, reach }))).toEqual(problems);
    });

    const HEX = /^prefix-[0-9a-f]{12}$/;
    const hidden = {
      parts: [
        { name: "name", allowed: /^[a-z]+$/ },
        { name: "key", allowed: HEX },
      ],
      ignoresCase: false,
      reach: "name",
    } as const;

    test("a segmentedId with a part no sample fits is refused, naming the part", () => {
      expect(refused(segmentedId(hidden))).toEqual([
        `${P}.id can't be checked: no sample fits the pattern ${HEX} of its part "key"; define it with segmentedIdWithExample, which takes an example`,
      ]);
    });

    test("one that gives an example is checked on it", () => {
      const withExample = segmentedIdWithExample({ ...hidden, example: { name: "acme", key: "prefix-0123456789ab" } });
      const named = { ...provider, resourceTypes: { ...provider.resourceTypes, monitor: { ...monitor, id: withExample } } };
      expect(extract({ observability: named })).toHaveProperty("_tag", "Success");
      // The same format, reading an id with a part that holds a "*".
      const example = Symbol.for("jive.resourceProvider.segmentedIdExample");
      const careless = {
        ...withExample,
        parseId: (text: string) => (text === "acme/*" ? withExample.parseId("acme/prefix-0123456789ab") : withExample.parseId(text)),
      };
      for (const key of [METADATA, example]) Object.defineProperty(careless, key, { value: Reflect.get(withExample, key) });
      expect(refused(careless)).toEqual([`${P}.id.parseId("acme/*") accepted unsafe value "*" for part "key"`]);
    });

    test("a segmentedId that names a part twice is refused", () => {
      const twice = segmentedId({
        parts: [
          { name: "name", allowed: /^a$/ },
          { name: "name", allowed: /^b$/ },
        ],
        ignoresCase: false,
        reach: "name",
      });
      expect(refused(twice)).toContain(`${P}.id segmentedId declares duplicate part "name"`);
    });

    /** `monitorId` with a function changed, still marked as the `segmentedId` it was. */
    const changed = (functions: Readonly<Record<string, unknown>>) =>
      Object.defineProperty({ ...monitorId, ...functions }, METADATA, { value: Reflect.get(monitorId, METADATA) });
    const METADATA = Symbol.for("jive.resourceProvider.segmentedId");

    test("a segmentedId that loses an id, or reads one as another, is refused", () => {
      expect(refused(changed({ parseId: () => Option.none() }))).toEqual([`${P}.id.parseId("a/a") failed to round-trip an id produced by fromParts`]);
      expect(refused(changed({ parseId: (text: string) => monitorId.parseId(text === "a/a" ? "b/a" : text) }))).toEqual([
        `${P}.id did not round-trip id/reach identically ("a/a" -> "b/a")`,
        `${P}.id did not round-trip parts identically ({"project":"a","monitor":"a"} -> {"project":"b","monitor":"a"})`,
        `${P}.id.fromParts(parseId(id).parts) did not rebuild the same id ("a/a")`,
      ]);
      expect(refused(changed({ fromParts: () => Option.none() }))).toEqual([
        `${P}.id.fromParts rejected a sample matching every part pattern ({"project":"a","monitor":"a"})`,
      ]);
    });
  });

  test("accepts JS reserved words like 'package' as resourceTypes keys while keeping module/export/operation restrictions", () => {
    const packageId = segmentedId({
      parts: [
        { name: "project", allowed: /^[a-z0-9-]+$/ },
        { name: "name", allowed: /^[a-z0-9._-]+$/ },
      ],
      ignoresCase: false,
      reach: "project",
    });
    const named = { ...provider, resourceTypes: { project, package: { ...monitor, module: "packages", id: packageId } } };
    expect(extract({ observability: named })).toMatchObject({
      success: {
        resourceTypes: [
          { name: "project", module: "projects" },
          { name: "package", module: "packages" },
        ],
      },
    });
  });

  test("publishes the exact hyphenated resource key in declarations, setup and operation references", () => {
    const resourceType = "generative-inference";
    const resourceArguments = [{ argument: "model", provider: "agentic", resourceType, optional: false }] as const;
    const idArguments = [{ argument: "model", resourceType, permission: "read" }];
    const agentic = defineResourceProvider({
      kind: "agentic",
      resourceTypes: {
        "generative-inference": { ...project, module: "inference" },
        monitor: {
          ...monitor,
          setup: Option.some({ ...SETUP_DEFAULTS, requires: "write", resourceArguments, returns: v.null() }),
          operations: {
            inspect: { ...OPERATION_DEFAULTS, requires: "read", args: { model: v.string() }, idArguments, returns: v.null() },
          },
        },
      },
    });
    const manifest = Result.getOrThrow(extract({ agentic }, "agentic"));
    const json = published(manifest);
    expect(json.resourceTypes).toMatchObject([
      { name: "generative-inference", module: "inference", cli: { name: "generative-inference" } },
      { name: "monitor", setup: { resourceArguments }, operations: [{ name: "inspect", idArguments }] },
    ]);
    expect(Schema.decodeUnknownSync(Schema.fromJsonString(ResourceProviderManifestSchema))(JSON.stringify(json))).toEqual(manifest);
  });

  test.each([
    { name: "package", valid: true },
    { name: "class", valid: true },
    { name: "default", valid: true },
    { name: "import", valid: true },
    { name: "monitor_1", valid: true },
    { name: "$item", valid: true },
    { name: "my-package", valid: true },
    { name: "model-2-small", valid: true },
    { name: "Model-name", valid: false },
    { name: "model-Name", valid: false },
    { name: "model_1-name", valid: false },
    { name: "1-model", valid: false },
    { name: "-model", valid: false },
    { name: "model-", valid: false },
    { name: "model--name", valid: false },
    { name: "model.name", valid: false },
    { name: "my package", valid: false },
    { name: "1package", valid: false },
    { name: "", valid: false },
    { name: "__proto__", valid: false },
    { name: "constructor", valid: false },
    { name: "prototype", valid: false },
  ])("ResourceTypeNameSchema & isValidResourceTypeName handle $name -> $valid", ({ name, valid }) => {
    expect(isValidResourceTypeName(name)).toBe(valid);
    expect(Result.isSuccess(Schema.decodeUnknownResult(ResourceTypeNameSchema)(name))).toBe(valid);
    const reference = { argument: "source", resourceType: name };
    expect(Result.isSuccess(Schema.decodeUnknownResult(SerializedIdArgumentSchema)({ ...reference, permission: "read" }))).toBe(valid);
    expect(Result.isSuccess(Schema.decodeUnknownResult(SerializedResourceArgumentSchema)({ ...reference, provider: "observability", optional: false }))).toBe(
      valid,
    );
    // Previously published keys and references remain readable even when a new declaration would be invalid.
    const validDeclaration = ["package", "class", "default", "import"].includes(name);
    expect(Result.isSuccess(extract({ observability: { ...provider, resourceTypes: Object.fromEntries([[name, project]]) } }))).toBe(validDeclaration);
  });

  test("rejects a reserved keyword as the export's name", () => {
    const input = { provider, packageName: "jive-resource-provider-observability", maybeConfiguredKind: Option.none() };
    expect(validateResourceProvider({ ...input, exportName: "observability" })).toHaveProperty("_tag", "Success");
    expect(validateResourceProvider({ ...input, exportName: "package" })).toEqual(
      Result.fail(['provider export name "package" must be a valid non-reserved JavaScript identifier']),
    );
  });

  test("ResourceProviderManifestSchema reads what is published, and refuses reserved keywords in it", () => {
    const json = published(Result.getOrThrow(extract({ observability: provider })));
    const operation = { name: "ping", requires: "read", idArguments: [], args: {}, returns: { type: "null" } };
    const withTypes = (change: Readonly<Record<string, unknown>>) => ({
      ...json,
      resourceTypes: json.resourceTypes.map(({ cli: _cli, ...type }) => ({ ...type, ...change })),
    });
    expect(isDecodable(json)).toBe(true);
    expect(isDecodable({ ...json, exportName: "package" })).toBe(false);
    expect(isDecodable(withTypes({ module: "package" }))).toBe(false);
    expect(isDecodable(withTypes({ operations: [operation] }))).toBe(true);
    expect(isDecodable(withTypes({ operations: [{ ...operation, name: "class" }] }))).toBe(false);
    expect(isDecodable(withTypes({ operations: [{ ...operation, authorizeAt: "resource" }] }))).toBe(false);
  });
});

describe("extractResourceProviderManifest multi-export strict-superset resolution", () => {
  const serverId = segmentedId({
    parts: [{ name: "server", allowed: /^[a-z0-9-]+$/ }],
    ignoresCase: false,
    reach: "server",
  });

  const deploymentId = segmentedId({
    parts: [
      { name: "server", allowed: /^[a-z0-9-]+$/ },
      { name: "deployment", allowed: /^[a-z0-9-]+$/ },
    ],
    ignoresCase: false,
    reach: "server",
  });

  const volumeId = segmentedId({
    parts: [
      { name: "server", allowed: /^[a-z0-9-]+$/ },
      { name: "volume", allowed: /^[a-z0-9-]+$/ },
    ],
    ignoresCase: false,
    reach: "server",
  });

  const SERVER = { label: "Servers", spec: v.object({ server: v.string(), region: v.string() }) };
  const makeServerType = ({ label, spec }: typeof SERVER) =>
    defineResourceType({
      module: "servers",
      label,
      description: "Backend host servers",
      spec,
      resource: v.object({ id: v.string(), server: v.string(), region: v.string() }),
      changes: v.object({}),
      parent: v.object({}),
      id: serverId,
      createdIn: {
        id: serverId,
        readId: ({ server }) => serverId.fromParts({ server }),
        write: (spec, { parts }) => ({ ...spec, server: parts.server }),
      },
      listedIn: "everything",
      idAfterChanges: () => "unchanged",
      permissions: ["read", "write"],
      requires: { create: "write", get: "read", list: "read", update: "write", remove: "write" },
      operations: {},
    });

  const makeDeploymentType = () =>
    defineResourceType({
      module: "deployments",
      label: "Deployments",
      description: "Server deployments",
      spec: v.object({ server: v.string(), deployment: v.string() }),
      resource: v.object({ id: v.string(), server: v.string(), deployment: v.string() }),
      changes: v.object({}),
      parent: v.object({ server: v.string() }),
      id: deploymentId,
      createdIn: {
        id: serverId,
        readId: ({ server }) => serverId.fromParts({ server }),
        write: (spec, { parts }) => ({ ...spec, server: parts.server }),
      },
      listedIn: {
        id: serverId,
        readId: ({ server }) => serverId.fromParts({ server }),
        write: (_p, { parts }) => ({ server: parts.server }),
      },
      idAfterChanges: () => "unchanged",
      permissions: ["read", "deploy"],
      requires: { create: "deploy", get: "read", list: "read", update: "deploy", remove: "deploy" },
      operations: {},
    });

  const makeVolumeType = () =>
    defineResourceType({
      module: "volumes",
      label: "Volumes",
      description: "Attached volumes",
      spec: v.object({ server: v.string(), volume: v.string() }),
      resource: v.object({ id: v.string(), server: v.string(), volume: v.string() }),
      changes: v.object({}),
      parent: v.object({ server: v.string() }),
      id: volumeId,
      createdIn: {
        id: serverId,
        readId: ({ server }) => serverId.fromParts({ server }),
        write: (spec, { parts }) => ({ ...spec, server: parts.server }),
      },
      listedIn: {
        id: serverId,
        readId: ({ server }) => serverId.fromParts({ server }),
        write: (_p, { parts }) => ({ server: parts.server }),
      },
      idAfterChanges: () => "unchanged",
      permissions: ["read", "write"],
      requires: { create: "write", get: "read", list: "read", update: "write", remove: "write" },
      operations: {},
    });

  const server = makeServerType(SERVER);
  const deployment = makeDeploymentType();
  const backendHost = defineResourceProvider({ kind: "backend-host", resourceTypes: { server } });
  const backendHostWithDeployments = defineResourceProvider({ kind: "backend-host", resourceTypes: { server, deployment } });

  test("succeeds for a valid base + strict-superset variant and emits the superset manifest", () => {
    const manifest = Result.getOrThrow(extract({ backendHost, backendHostWithDeployments }, "backend-host"));
    expect(manifest).toMatchObject({ kind: "backend-host", exportName: "backendHostWithDeployments" });
    expect(manifest.resourceTypes.map(({ name, module }) => ({ name, module }))).toEqual([
      { name: "server", module: "servers" },
      { name: "deployment", module: "deployments" },
    ]);
    expect(isDecodable(published(manifest))).toBe(true);
  });

  test("treats deep-JSON-equal overlapping resource types as matching even with different object key order", () => {
    const reordered = makeServerType({ ...SERVER, spec: v.object({ region: v.string(), server: v.string() }) });
    const superset = defineResourceProvider({ kind: "backend-host", resourceTypes: { server: reordered, deployment } });
    expect(extract({ backendHost, superset }, "backend-host")).toMatchObject({ success: { exportName: "superset" } });
  });

  test("fails when overlapping resource type definitions conflict", () => {
    const relabelled = makeServerType({ ...SERVER, label: "Compute Servers" });
    const superset = defineResourceProvider({ kind: "backend-host", resourceTypes: { server: relabelled, deployment } });
    expect(extract({ backendHost, superset }, "backend-host")).toEqual(
      Result.fail([
        'The main entry exports multiple ResourceProviderDefinition values, but resourceTypes.server in "backendHost" conflicts with superset export "superset"',
      ]),
    );
  });

  test("fails on disjoint or partially overlapping multi-exports with no strict superset", () => {
    const deploymentOnly = defineResourceProvider({ kind: "backend-host", resourceTypes: { deployment } });
    expect(extract({ serverOnly: backendHost, deploymentOnly }, "backend-host")).toEqual(
      Result.fail([
        "The main entry exports multiple ResourceProviderDefinition values (deploymentOnly (deployment), serverOnly (server)) with no unique strict superset covering all resourceTypes (deployment, server): export a single provider or a unique strict-superset variant",
      ]),
    );

    const withVolumes = defineResourceProvider({ kind: "backend-host", resourceTypes: { server, volume: makeVolumeType() } });
    expect(extract({ withVolumes, withDeployments: backendHostWithDeployments }, "backend-host")).toEqual(
      Result.fail([
        "The main entry exports multiple ResourceProviderDefinition values (withDeployments (deployment, server), withVolumes (server, volume)) with no unique strict superset covering all resourceTypes (deployment, server, volume): export a single provider or a unique strict-superset variant",
      ]),
    );
  });

  test("fails on duplicate identical-key exports", () => {
    expect(extract({ backendHostA: backendHost, backendHostB: backendHost }, "backend-host")).toEqual(
      Result.fail([
        "The main entry exports multiple ResourceProviderDefinition values (backendHostA (server), backendHostB (server)) with identical largest resourceTypes keys (backendHostA, backendHostB all declare [server]): export a single provider or a unique strict-superset variant",
      ]),
    );
    const twoLargest = { backendHost, backendHostFullA: backendHostWithDeployments, backendHostFullB: backendHostWithDeployments };
    expect(extract(twoLargest, "backend-host")).toEqual(
      Result.fail([
        "The main entry exports multiple ResourceProviderDefinition values (backendHost (server), backendHostFullA (deployment, server), backendHostFullB (deployment, server)) with identical largest resourceTypes keys (backendHostFullA, backendHostFullB all declare [deployment, server]): export a single provider or a unique strict-superset variant",
      ]),
    );
  });

  test("fails when exports have differing kind values or any export fails contract validation", () => {
    const otherKind = ['export "otherHost": provider.kind is "other-host", but package "jive-resource-provider-backend-host" requires kind "backend-host"'];
    const wrongSuperset = defineResourceProvider({ kind: "other-host", resourceTypes: { server, deployment } });
    expect(extract({ backendHost, otherHost: wrongSuperset }, "backend-host")).toEqual(Result.fail(otherKind));
    const wrongSubset = defineResourceProvider({ kind: "other-host", resourceTypes: { server } });
    expect(extract({ otherHost: wrongSubset, backendHostWithDeployments }, "backend-host")).toEqual(Result.fail(otherKind));

    const requires = { create: "nonexistent", get: "read", list: "read", update: "write", remove: "write" };
    const brokenBase = defineResourceProvider({ kind: "backend-host", resourceTypes: { server: { ...server, requires } } });
    expect(extract({ brokenBase, backendHostWithDeployments }, "backend-host")).toEqual(
      Result.fail([
        'export "brokenBase": resourceTypes.server.requires.create names "nonexistent", which is not in resourceTypes.server.permissions (read, write)',
      ]),
    );
  });

  test("detects setup conflicts across multi-export strict-superset variants and accepts matching setups", () => {
    const makeServerWithSetup = (environmentOptional: boolean) => ({
      ...server,
      setup: Option.some({
        ...SETUP_DEFAULTS,
        requires: "write" as const,
        resourceArguments: [{ argument: "repository", provider: "git-host", resourceType: "repository", optional: false }] as const,
        args: { environment: environmentOptional ? v.optional(v.string()) : v.string() },
        returns: v.object({ status: v.literal("ready") }),
      }),
    });

    const matching = Result.getOrThrow(
      extract(
        {
          backendHost: defineResourceProvider({ kind: "backend-host", resourceTypes: { server: makeServerWithSetup(true) } }),
          backendHostWithDeployments: defineResourceProvider({
            kind: "backend-host",
            resourceTypes: { server: makeServerWithSetup(true), deployment },
          }),
        },
        "backend-host",
      ),
    );
    expect(matching.resourceTypes.map(({ setup }) => Option.map(setup, ({ resourceArguments }) => resourceArguments))).toEqual([
      Option.some([{ argument: "repository", provider: "git-host", resourceType: "repository", optional: false }]),
      Option.none(),
    ]);

    expect(
      extract(
        {
          backendHost: defineResourceProvider({ kind: "backend-host", resourceTypes: { server: makeServerWithSetup(true) } }),
          backendHostWithDeployments: defineResourceProvider({
            kind: "backend-host",
            resourceTypes: { server: makeServerWithSetup(false), deployment },
          }),
        },
        "backend-host",
      ),
    ).toEqual(
      Result.fail([
        'The main entry exports multiple ResourceProviderDefinition values, but resourceTypes.server in "backendHost" conflicts with superset export "backendHostWithDeployments"',
      ]),
    );
  });
});

describe("cross-resource setup contracts", () => {
  const packageId = segmentedId({
    parts: [
      { name: "organization", allowed: /^[a-z0-9-]+$/ },
      { name: "name", allowed: /^[a-z0-9._-]+$/ },
    ],
    ignoresCase: false,
    reach: "organization",
  });

  const packageResource = v.object({ id: v.string(), organization: v.string(), name: v.string() });
  const basePackageType = defineResourceType({
    module: "packages",
    label: "Packages",
    description: "Published packages",
    spec: v.object({ organization: v.string(), name: v.string() }),
    resource: packageResource,
    changes: v.object({}),
    parent: v.object({}),
    id: packageId,
    createdIn: {
      id: packageId,
      readId: packageId.fromParts,
      write: (_s, { parts }) => ({ organization: parts.organization, name: parts.name }),
    },
    listedIn: "everything",
    idAfterChanges: () => "unchanged",
    permissions: ["read", "publish", "administer"],
    requires: { create: "publish", get: "read", list: "read", update: "administer", remove: "administer" },
    operations: {},
  });

  const withPackage = (change: Readonly<Record<string, unknown>>) => ({
    kind: "package-registry",
    resourceTypes: { package: { ...basePackageType, ...change } },
  });

  test("serializes and round-trips package-registry.package setup referencing git-host.repository", () => {
    const setupDef = {
      ...SETUP_DEFAULTS,
      requires: "publish" as const,
      resourceArguments: [
        { argument: "repository", provider: "git-host", resourceType: "repository", optional: false },
        { argument: "fallbackPackage", provider: "package-registry", resourceType: "package", optional: true },
      ] as const,
      args: {
        access: v.optional(v.union(v.literal("public"), v.literal("restricted"))),
        workflowFile: v.optional(v.string()),
        environment: v.string(),
      },
      returns: ensuredOf(packageResource),
    };

    const provider = defineResourceProvider({
      kind: "package-registry",
      resourceTypes: {
        package: defineResourceType({
          module: "packages",
          label: "Packages",
          description: "Published packages",
          spec: v.object({ organization: v.string(), name: v.string() }),
          resource: packageResource,
          changes: v.object({}),
          parent: v.object({}),
          id: packageId,
          createdIn: {
            id: packageId,
            readId: packageId.fromParts,
            write: (_s, { parts }) => ({ organization: parts.organization, name: parts.name }),
          },
          listedIn: "everything",
          idAfterChanges: () => "unchanged",
          permissions: ["read", "publish", "administer"],
          requires: { create: "publish", get: "read", list: "read", update: "administer", remove: "administer" },
          setup: setupDef,
          operations: {},
        }),
      },
    });

    const manifest = Result.getOrThrow(extract({ packageRegistry: provider }, "package-registry"));
    const pkgType = Option.getOrThrow(Option.fromUndefinedOr(manifest.resourceTypes[0]));
    expect(pkgType.name).toBe("package");
    const serializedSetup = Option.getOrThrow(pkgType.setup);
    expect(serializedSetup.requires).toBe("publish");
    expect(serializedSetup.authorizeAt).toEqual(Option.none());
    expect(serializedSetup.resourceArguments).toEqual([
      { argument: "repository", provider: "git-host", resourceType: "repository", optional: false },
      { argument: "fallbackPackage", provider: "package-registry", resourceType: "package", optional: true },
    ]);
    expect(serializedSetup.args).toEqual({
      access: {
        fieldType: {
          type: "union",
          value: [
            { type: "literal", value: "public" },
            { type: "literal", value: "restricted" },
          ],
        },
        optional: true,
      },
      workflowFile: { fieldType: { type: "string" }, optional: true },
      environment: { fieldType: { type: "string" }, optional: false },
    });
    expect(serializedSetup.returns.type).toBe("union");

    // Published JSON encodes setup cleanly without authorizeAt when authorizeOn is "resource", and decodes back identically.
    const json = published(manifest);
    const serializedJsonText = JSON.stringify(json);
    expect(serializedJsonText).toContain('"setup":{"requires":"publish","resourceArguments":[');
    expect(serializedJsonText).not.toContain('"authorizeAt"');
    expect(Schema.decodeUnknownSync(Schema.fromJsonString(ResourceProviderManifestSchema), { onExcessProperty: "error" })(serializedJsonText)).toEqual(
      manifest,
    );

    // JSON Schema generation succeeds cleanly (no filtered Record key schemas or nullable optional traps).
    const jsonSchemaDoc = Schema.toJsonSchemaDocument(ResourceProviderManifestSchema);
    expect(jsonSchemaDoc.schema).toBeDefined();

    // Direct serializeSetup helper matches manifest serialization identically.
    expect(serializeSetup(setupDef, "package-registry.resourceTypes.package.setup")).toEqual(Result.succeed(serializedSetup));
  });

  test("omits setup in published JSON for backwards compatibility when setup is not declared", () => {
    const provider = defineResourceProvider({ kind: "package-registry", resourceTypes: { package: basePackageType } });
    const manifest = Result.getOrThrow(extract({ packageRegistry: provider }, "package-registry"));
    const pkgType = Option.getOrThrow(Option.fromUndefinedOr(manifest.resourceTypes[0]));
    expect(pkgType.setup).toEqual(Option.none());

    const json = published(manifest);
    expect(json.resourceTypes.map((type) => "setup" in type)).toEqual([false]);
    expect(isDecodable(json)).toBe(true);

    // Schema rejects explicit `setup: null` because `setup` uses Schema.OptionFromOptionalKey.
    const withNullSetup = JSON.parse(JSON.stringify(json).replace('"operations":[]', '"setup":null,"operations":[]'));
    expect(isDecodable(withNullSetup)).toBe(false);
  });

  test("supports setup without extra args, empty resourceArguments, and authorizeOn: createdIn with spec arg", () => {
    const withoutArgs = withPackage({
      setup: Option.some({
        ...SETUP_DEFAULTS,
        requires: "publish",
        resourceArguments: [{ argument: "repository", provider: "git-host", resourceType: "repository", optional: false }],
        returns: v.object({ status: v.literal("ready") }),
      }),
    });
    const manifest1 = Result.getOrThrow(extract({ packageRegistry: withoutArgs }, "package-registry"));
    const setup1 = Option.getOrThrow(Option.getOrThrow(Option.fromUndefinedOr(manifest1.resourceTypes[0])).setup);
    expect(setup1.args).toEqual({});

    const withCreatedInAndSpec = withPackage({
      setup: Option.some({
        requires: "administer",
        authorizeOn: "createdIn",
        resourceArguments: [],
        args: { spec: v.object({ name: v.string() }) },
        returns: v.object({ status: v.literal("ready") }),
      }),
    });
    const manifest2 = Result.getOrThrow(extract({ packageRegistry: withCreatedInAndSpec }, "package-registry"));
    const setup2 = Option.getOrThrow(Option.getOrThrow(Option.fromUndefinedOr(manifest2.resourceTypes[0])).setup);
    expect(setup2.authorizeAt).toEqual(Option.some("createdIn"));
    expect(setup2.resourceArguments).toEqual([]);
    expect(Object.keys(setup2.args)).toEqual(["spec"]);
    expect(JSON.stringify(published(manifest2))).toContain('"authorizeAt":"createdIn"');
  });

  test("rejects operations named 'setup'", () => {
    const withSetupOp = withPackage({
      operations: { setup: { ...OPERATION_DEFAULTS, args: {}, returns: v.null(), requires: "publish" } },
    });
    expect(extract({ packageRegistry: withSetupOp }, "package-registry")).toEqual(
      Result.fail([
        'resourceTypes.package.operations.setup collides with reserved lifecycle action "setup"; declare setup on resourceTypes.package.setup instead',
      ]),
    );
  });

  test("rejects invalid setup definitions (undeclared permission, malformed references, invalid validators, reserved/prototype names)", () => {
    const validate = (setup: unknown) => extract({ packageRegistry: withPackage({ setup }) }, "package-registry");

    // Non-Option setup field
    expect(Result.isFailure(validate("not-an-option"))).toBe(true);
    // Non-object inside Option.some
    expect(Result.isFailure(validate(Option.some("not-an-object")))).toBe(true);

    // Undeclared permission
    const badPerm = validate(
      Option.some({
        ...SETUP_DEFAULTS,
        requires: "delete-all",
        resourceArguments: [{ argument: "repository", provider: "git-host", resourceType: "repository", optional: false }],
        returns: v.null(),
      }),
    );
    expect(Result.isFailure(badPerm)).toBe(true);
    expect(Option.getOrThrow(Result.getFailure(badPerm)).join("\n")).toContain('names "delete-all"');

    // Invalid authorizeOn (including 0.1-style authorizeAt)
    const badAuthOn = validate(
      Option.some({
        requires: "publish",
        authorizeOn: "listedIn",
        resourceArguments: [],
        args: {},
        returns: v.null(),
      }),
    );
    expect(Result.isFailure(badAuthOn)).toBe(true);
    expect(Option.getOrThrow(Result.getFailure(badAuthOn)).join("\n")).toContain('authorizeOn must be "resource" or "createdIn"');

    // The defaults with the old name beside them, which compiles and would be authorized on the resource
    const oldName = validate(Option.some({ ...SETUP_DEFAULTS, authorizeAt: "createdIn", requires: "publish", resourceArguments: [], returns: v.null() }));
    expect(Option.getOrThrow(Result.getFailure(oldName)).join("\n")).toContain("setup.authorizeAt is no field of a definition");

    // Malformed provider references
    for (const badProvider of ["", "Git-Host", "git_host", "git/host", "git.host", "__proto__", "-git"]) {
      const res = validate(
        Option.some({
          ...SETUP_DEFAULTS,
          requires: "publish",
          resourceArguments: [{ argument: "repository", provider: badProvider, resourceType: "repository", optional: false }],
          returns: v.null(),
        }),
      );
      expect(Result.isFailure(res)).toBe(true);
      expect(Option.getOrThrow(Result.getFailure(res)).join("\n")).toContain("lowercase kebab-case");
    }

    // Malformed resourceType references (including prototype keys)
    for (const badType of ["", "my--repo", "1repo", "a/b", "__proto__", "constructor", "prototype"]) {
      const res = validate(
        Option.some({
          ...SETUP_DEFAULTS,
          requires: "publish",
          resourceArguments: [{ argument: "repository", provider: "git-host", resourceType: badType, optional: false }],
          returns: v.null(),
        }),
      );
      expect(Result.isFailure(res)).toBe(true);
    }

    // Reserved, invalid, and prototype argument names in resourceArguments
    const reserved = ["id", "connection", "organization", "caller", "spec"];
    for (const badArg of ["", "my-arg", "1arg", "class", "package", ...reserved, "__proto__", "constructor", "prototype"]) {
      const res = validate(
        Option.some({
          ...SETUP_DEFAULTS,
          requires: "publish",
          resourceArguments: [{ argument: badArg, provider: "git-host", resourceType: "repository", optional: false }],
          returns: v.null(),
        }),
      );
      expect(Result.isFailure(res)).toBe(true);
    }

    // Duplicate resourceArguments entry
    const dupArg = validate(
      Option.some({
        ...SETUP_DEFAULTS,
        requires: "publish",
        resourceArguments: [
          { argument: "repository", provider: "git-host", resourceType: "repository", optional: false },
          { argument: "repository", provider: "git-host", resourceType: "repository", optional: true },
        ],
        returns: v.null(),
      }),
    );
    expect(Result.isFailure(dupArg)).toBe(true);
    expect(Option.getOrThrow(Result.getFailure(dupArg)).join("\n")).toContain('declares "repository" more than once');

    // Non-boolean optional flag
    const badOptional = validate(
      Option.some({
        ...SETUP_DEFAULTS,
        requires: "publish",
        resourceArguments: [{ argument: "repository", provider: "git-host", resourceType: "repository", optional: "yes" }],
        returns: v.null(),
      }),
    );
    expect(Result.isFailure(badOptional)).toBe(true);
    expect(Option.getOrThrow(Result.getFailure(badOptional)).join("\n")).toContain("optional must be a boolean");

    // Collision between resourceArguments and args
    const argCollision = validate(
      Option.some({
        ...SETUP_DEFAULTS,
        requires: "publish",
        resourceArguments: [{ argument: "repository", provider: "git-host", resourceType: "repository", optional: false }],
        args: { repository: v.string() },
        returns: v.null(),
      }),
    );
    expect(Result.isFailure(argCollision)).toBe(true);
    expect(Option.getOrThrow(Result.getFailure(argCollision)).join("\n")).toContain("collides with resourceTypes.package.setup.resourceArguments.repository");

    // Reserved & prototype keys in setup.args (using Object.fromEntries so __proto__ is an own enumerable property)
    for (const badExtraArg of [...reserved, "class", "__proto__", "constructor", "prototype", "bad-name"]) {
      const res = validate(
        Option.some({
          ...SETUP_DEFAULTS,
          requires: "publish",
          resourceArguments: [],
          args: Object.fromEntries([[badExtraArg, v.string()]]),
          returns: v.null(),
        }),
      );
      expect(Result.isFailure(res)).toBe(true);
    }

    // Invalid arg validator & non-object args
    const badArgValidator = validate(
      Option.some({
        ...SETUP_DEFAULTS,
        requires: "publish",
        resourceArguments: [],
        args: { workflowFile: "not-a-validator" },
        returns: v.null(),
      }),
    );
    expect(Result.isFailure(badArgValidator)).toBe(true);
    expect(Option.getOrThrow(Result.getFailure(badArgValidator)).join("\n")).toContain("is not a Convex validator");

    expect(
      Result.isFailure(validate(Option.some({ requires: "publish", authorizeOn: "resource", resourceArguments: [], args: "bad", returns: v.null() }))),
    ).toBe(true);

    // Invalid return validator & optional return validator
    expect(Result.isFailure(validate(Option.some({ ...SETUP_DEFAULTS, requires: "publish", resourceArguments: [], returns: { type: "string" } })))).toBe(true);

    const optionalReturn = validate(
      Option.some({
        ...SETUP_DEFAULTS,
        requires: "publish",
        resourceArguments: [],
        returns: v.optional(v.string()),
      }),
    );
    expect(Result.isFailure(optionalReturn)).toBe(true);
    expect(Option.getOrThrow(Result.getFailure(optionalReturn)).join("\n")).toContain("cannot be an optional Convex validator");

    // Non-array resourceArguments
    expect(Result.isFailure(validate(Option.some({ ...SETUP_DEFAULTS, requires: "publish", resourceArguments: "not-an-array", returns: v.null() })))).toBe(
      true,
    );
  });

  test.each([
    { name: "repository", valid: true },
    { name: "workflowFile_1", valid: true },
    { name: "$ref", valid: true },
    { name: "package", valid: false },
    { name: "class", valid: false },
    { name: "__proto__", valid: false },
    { name: "constructor", valid: false },
    { name: "prototype", valid: false },
    { name: "my-arg", valid: false },
    { name: "1arg", valid: false },
    { name: "", valid: false },
  ])("ArgumentNameSchema & isValidArgumentName handle $name -> $valid", ({ name, valid }) => {
    expect(isValidArgumentName(name)).toBe(valid);
    expect(Result.isSuccess(Schema.decodeUnknownResult(ArgumentNameSchema)(name))).toBe(valid);
  });

  test("SerializedSetupSchema rejects duplicate, colliding, reserved, and prototype names on direct decode", () => {
    const valid = {
      requires: "publish",
      resourceArguments: [{ argument: "repository", provider: "git-host", resourceType: "repository", optional: false }],
      args: { environment: { fieldType: { type: "string" }, optional: false } },
      returns: { type: "null" },
    };
    expect(Result.isSuccess(Schema.decodeUnknownResult(SerializedSetupSchema)(valid))).toBe(true);

    expect(
      Result.isFailure(
        Schema.decodeUnknownResult(SerializedSetupSchema)({
          ...valid,
          resourceArguments: [
            { argument: "repository", provider: "git-host", resourceType: "repository", optional: false },
            { argument: "repository", provider: "git-host", resourceType: "repository", optional: true },
          ],
        }),
      ),
    ).toBe(true);

    expect(
      Result.isFailure(
        Schema.decodeUnknownResult(SerializedSetupSchema)({
          ...valid,
          args: { repository: { fieldType: { type: "string" }, optional: false } },
        }),
      ),
    ).toBe(true);

    expect(
      Result.isFailure(
        Schema.decodeUnknownResult(SerializedSetupSchema)({
          ...valid,
          resourceArguments: [{ argument: "id", provider: "git-host", resourceType: "repository", optional: false }],
        }),
      ),
    ).toBe(true);

    const protoArgs: unknown = JSON.parse('{"__proto__":{"fieldType":{"type":"string"},"optional":false}}');
    expect(
      Result.isFailure(
        Schema.decodeUnknownResult(SerializedSetupSchema)({
          ...valid,
          args: protoArgs,
        }),
      ),
    ).toBe(true);
  });

  test("serializes execution and watchable only when non-default and validates SerializedOperationSchema directly", () => {
    const withExecutions = defineResourceProvider({
      kind: "observability",
      resourceTypes: {
        project: defineResourceType({
          module: "projects",
          label: "Projects",
          description: "Observability projects",
          spec: v.object({ project: v.string() }),
          resource: v.object({ id: v.string(), project: v.string() }),
          changes: v.object({}),
          parent: v.object({}),
          id: projectId,
          createdIn: { id: projectId, readId: projectId.fromParts, write: (_s, { parts }) => ({ project: parts.project }) },
          listedIn: "everything",
          idAfterChanges: () => "unchanged",
          permissions: ["read", "write"],
          requires: { create: "write", get: "read", list: "read", update: "write", remove: "write" },
          operations: {
            defaultAction: { ...OPERATION_DEFAULTS, args: {}, returns: v.null(), requires: "read" },
            explicitAction: { ...OPERATION_DEFAULTS, execution: "action", args: {}, returns: v.null(), requires: "read" },
            mutateState: { ...OPERATION_DEFAULTS, execution: "mutation", args: { value: v.number() }, returns: v.boolean(), requires: "write" },
            readState: { ...OPERATION_DEFAULTS, execution: "query", args: {}, returns: v.string(), requires: "read" },
            readNotWatchable: { ...OPERATION_DEFAULTS, execution: "query", watchable: false, args: {}, returns: v.string(), requires: "read" },
            watchState: { ...OPERATION_DEFAULTS, execution: "query", watchable: true, args: {}, returns: v.array(v.string()), requires: "read" },
          },
        }),
      },
    });

    const manifest = Result.getOrThrow(extract({ observability: withExecutions }));
    const json = published(manifest);
    const ops = Option.getOrThrow(Arr.head(json.resourceTypes)).operations;
    const opNamed = (name: string) => Option.getOrThrow(Arr.findFirst(ops, (op) => op.name === name));

    expect("execution" in opNamed("defaultAction")).toBe(false);
    expect("watchable" in opNamed("defaultAction")).toBe(false);
    expect("execution" in opNamed("explicitAction")).toBe(false);
    expect("watchable" in opNamed("explicitAction")).toBe(false);
    expect(opNamed("mutateState")).toMatchObject({ execution: "mutation" });
    expect("watchable" in opNamed("mutateState")).toBe(false);
    expect(opNamed("readState")).toMatchObject({ execution: "query" });
    expect("watchable" in opNamed("readState")).toBe(false);
    expect(opNamed("readNotWatchable")).toMatchObject({ execution: "query" });
    expect("watchable" in opNamed("readNotWatchable")).toBe(false);
    expect(opNamed("watchState")).toMatchObject({ execution: "query", watchable: true });

    // Round-trip decode via ResourceProviderManifestSchema.
    expect(isDecodable(json)).toBe(true);
    expect(Schema.decodeUnknownSync(Schema.fromJsonString(ResourceProviderManifestSchema))(JSON.stringify(json))).toEqual(manifest);

    // Direct schema checks for OperationExecutionSchema and SerializedOperationSchema.
    expect(Result.isSuccess(Schema.decodeUnknownResult(OperationExecutionSchema)("action"))).toBe(true);
    expect(Result.isSuccess(Schema.decodeUnknownResult(OperationExecutionSchema)("mutation"))).toBe(true);
    expect(Result.isSuccess(Schema.decodeUnknownResult(OperationExecutionSchema)("query"))).toBe(true);
    expect(Result.isFailure(Schema.decodeUnknownResult(OperationExecutionSchema)("http"))).toBe(true);

    const baseOp = { name: "watch", requires: "read", idArguments: [], args: {}, returns: { type: "null" } };
    expect(Result.isSuccess(Schema.decodeUnknownResult(SerializedOperationSchema)(baseOp))).toBe(true);
    expect(Result.isSuccess(Schema.decodeUnknownResult(SerializedOperationSchema)({ ...baseOp, execution: "query", watchable: true }))).toBe(true);
    expect(Result.isFailure(Schema.decodeUnknownResult(SerializedOperationSchema)({ ...baseOp, watchable: true }))).toBe(true);
    expect(Result.isFailure(Schema.decodeUnknownResult(SerializedOperationSchema)({ ...baseOp, execution: "action", watchable: true }))).toBe(true);
    expect(Result.isFailure(Schema.decodeUnknownResult(SerializedOperationSchema)({ ...baseOp, execution: "mutation", watchable: true }))).toBe(true);
    expect(Result.isFailure(Schema.decodeUnknownResult(SerializedOperationSchema)({ ...baseOp, execution: "mutation", watchable: false }))).toBe(true);
  });
});

describe("typed resource event declarations", () => {
  const repoId = segmentedId({
    parts: [
      { name: "owner", allowed: /^[a-z0-9-]+$/ },
      { name: "name", allowed: /^[a-z0-9._-]+$/ },
    ],
    ignoresCase: true,
    reach: "owner",
  });

  const repoSpec = v.object({ owner: v.string(), name: v.string() });
  const repoResource = v.object({ id: v.string(), ...repoSpec.fields });

  const baseRepoType = defineResourceType({
    module: "repositories",
    label: "Repositories",
    description: "Git repositories",
    spec: repoSpec,
    resource: repoResource,
    changes: v.object({}),
    parent: v.object({}),
    id: repoId,
    createdIn: { id: repoId, readId: repoId.fromParts, write: (_s, { parts }) => ({ owner: parts.owner, name: parts.name }) },
    listedIn: "everything",
    idAfterChanges: () => "unchanged",
    permissions: ["read", "write"],
    requires: { create: "write", get: "read", list: "read", update: "write", remove: "write" },
    operations: {},
  });

  const withRepo = (change: Readonly<Record<string, unknown>>) => ({
    kind: "git-host",
    resourceTypes: { repository: { ...baseRepoType, ...change } },
  });

  test("serializes and round-trips declared resource events alongside operations in manifests", () => {
    const events = {
      "pull_request.opened": {
        description: "A pull request was opened",
        payload: v.object({
          number: v.number(),
          title: v.string(),
          headSha: v.string(),
          draft: v.optional(v.boolean()),
        }),
      },
      "pull_request.synchronize": {
        description: "New commits were pushed to a pull request",
        payload: v.object({
          number: v.number(),
          beforeSha: v.string(),
          afterSha: v.string(),
        }),
      },
    };

    const gitHost = defineResourceProvider({
      kind: "git-host",
      resourceTypes: {
        repository: defineResourceType({
          module: "repositories",
          label: "Repositories",
          description: "Git repositories",
          spec: repoSpec,
          resource: repoResource,
          changes: v.object({}),
          parent: v.object({}),
          id: repoId,
          createdIn: { id: repoId, readId: repoId.fromParts, write: (_s, { parts }) => ({ owner: parts.owner, name: parts.name }) },
          listedIn: "everything",
          idAfterChanges: () => "unchanged",
          permissions: ["read", "write"],
          requires: { create: "write", get: "read", list: "read", update: "write", remove: "write" },
          operations: {},
          events,
        }),
      },
    });

    const manifest = Result.getOrThrow(extract({ gitHost }, "git-host"));
    const repoType = Option.getOrThrow(Arr.head(manifest.resourceTypes));
    const serializedEvents = Option.getOrThrow(repoType.events);
    expect(serializedEvents).toEqual([
      {
        name: "pull_request.opened",
        description: "A pull request was opened",
        payload: {
          type: "object",
          value: {
            number: { fieldType: { type: "number" }, optional: false },
            title: { fieldType: { type: "string" }, optional: false },
            headSha: { fieldType: { type: "string" }, optional: false },
            draft: { fieldType: { type: "boolean" }, optional: true },
          },
        },
      },
      {
        name: "pull_request.synchronize",
        description: "New commits were pushed to a pull request",
        payload: {
          type: "object",
          value: {
            number: { fieldType: { type: "number" }, optional: false },
            beforeSha: { fieldType: { type: "string" }, optional: false },
            afterSha: { fieldType: { type: "string" }, optional: false },
          },
        },
      },
    ]);

    const json = published(manifest);
    const jsonText = JSON.stringify(json);
    expect(jsonText).toContain('"events":[{"name":"pull_request.opened"');
    expect(Schema.decodeUnknownSync(Schema.fromJsonString(ResourceProviderManifestSchema), { onExcessProperty: "error" })(jsonText)).toEqual(manifest);

    // JSON Schema generation succeeds cleanly with events present.
    expect(Schema.toJsonSchemaDocument(ResourceProviderManifestSchema).schema).toBeDefined();

    // Direct serializeEvent & serializeEvents helpers produce identical output.
    expect(serializeEvent("pull_request.opened", events["pull_request.opened"])).toEqual(Result.succeed(Option.getOrThrow(Arr.head(serializedEvents))));
    expect(serializeEvents(events)).toEqual(Result.succeed(serializedEvents));
  });

  test("omits events in published JSON when empty or omitted and decodes legacy manifests without events", () => {
    const providerWithoutEvents = defineResourceProvider({ kind: "git-host", resourceTypes: { repository: baseRepoType } });
    const manifest = Result.getOrThrow(extract({ gitHost: providerWithoutEvents }, "git-host"));
    const repoType = Option.getOrThrow(Arr.head(manifest.resourceTypes));
    expect(repoType.events).toEqual(Option.none());

    const json = published(manifest);
    expect(json.resourceTypes.map((type) => "events" in type)).toEqual([false]);
    expect(isDecodable(json)).toBe(true);

    // Legacy provider object lacking the `events` property altogether (pre-0.14.0) validates identically.
    const { events: _omitted, ...legacyRepoType } = baseRepoType;
    expect(extract({ gitHost: { kind: "git-host", resourceTypes: { repository: legacyRepoType } } }, "git-host")).toEqual(Result.succeed(manifest));
  });

  test("rejects invalid event definitions in validateResourceProvider and serializeEvent", () => {
    const validate = (events: unknown) => extract({ gitHost: withRepo({ events }) }, "git-host");
    const validEvent = { description: "Opened", payload: v.object({ number: v.number() }) };

    expect(validate([])).toEqual(Result.fail(["resourceTypes.repository.events must be a record of EventDefinition objects"]));
    expect(validate({ "pull_request.opened": "not-an-object" })).toEqual(
      Result.fail(["resourceTypes.repository.events.pull_request.opened must be an EventDefinition object"]),
    );
    expect(validate({ "pull request": validEvent })).toEqual(
      Result.fail([
        'resourceTypes.repository.events.pull request name "pull request" must be non-empty dot-separated alphanumeric/underscore/hyphen segments without whitespace',
      ]),
    );
    expect(validate({ "pull_request.opened": { ...validEvent, extraField: true } })).toEqual(
      Result.fail(["resourceTypes.repository.events.pull_request.opened.extraField is no field of a definition, which has description, payload"]),
    );
    expect(validate({ "pull_request.opened": { description: "   ", payload: v.object({}) } })).toEqual(
      Result.fail(["resourceTypes.repository.events.pull_request.opened.description must be a non-empty string"]),
    );
    expect(validate({ "pull_request.opened": { description: "Opened", payload: v.string() } })).toEqual(
      Result.fail(["resourceTypes.repository.events.pull_request.opened.payload must be a required Convex v.object(...) validator"]),
    );
    expect(validate({ "pull_request.opened": { description: "Opened", payload: v.optional(v.object({})) } })).toEqual(
      Result.fail(["resourceTypes.repository.events.pull_request.opened.payload must be a required Convex v.object(...) validator"]),
    );

    expect(Result.isFailure(serializeEvent("bad name", validEvent))).toBe(true);
    expect(Result.isFailure(serializeEvent("comment", { description: "", payload: v.object({}) }))).toBe(true);
  });

  test.each([
    { name: "comment", valid: true },
    { name: "pull_request.opened", valid: true },
    { name: "pull_request.synchronize", valid: true },
    { name: "check-run.completed", valid: true },
    { name: "v2_event.sub-event.1", valid: true },
    { name: "", valid: false },
    { name: " ", valid: false },
    { name: "pull request", valid: false },
    { name: "pull_request. opened", valid: false },
    { name: ".opened", valid: false },
    { name: "opened.", valid: false },
    { name: "a..b", valid: false },
    { name: "a/b", valid: false },
    { name: "__proto__", valid: false },
    { name: "constructor", valid: false },
    { name: "prototype", valid: false },
  ])("EventNameSchema & isValidEventName handle $name -> $valid", ({ name, valid }) => {
    expect(isValidEventName(name)).toBe(valid);
    expect(Result.isSuccess(Schema.decodeUnknownResult(EventNameSchema)(name))).toBe(valid);
  });

  test("SerializedEventSchema rejects non-object payloads and SerializedResourceTypeSchema rejects duplicate event names", () => {
    const validSerializedEvent = {
      name: "pull_request.opened",
      description: "A pull request was opened",
      payload: { type: "object", value: { number: { fieldType: { type: "number" }, optional: false } } },
    };
    expect(Result.isSuccess(Schema.decodeUnknownResult(SerializedEventSchema)(validSerializedEvent))).toBe(true);
    expect(Result.isFailure(Schema.decodeUnknownResult(SerializedEventSchema)({ ...validSerializedEvent, payload: { type: "string" } }))).toBe(true);
    expect(Result.isFailure(Schema.decodeUnknownResult(SerializedEventSchema)({ ...validSerializedEvent, name: "bad name" }))).toBe(true);

    const baseManifest = published(
      Result.getOrThrow(extract({ gitHost: defineResourceProvider({ kind: "git-host", resourceTypes: { repository: baseRepoType } }) }, "git-host")),
    );
    const baseTypeJson = Option.getOrThrow(Arr.head(baseManifest.resourceTypes));
    expect(Result.isSuccess(Schema.decodeUnknownResult(SerializedResourceTypeSchema)({ ...baseTypeJson, events: [validSerializedEvent] }))).toBe(true);
    expect(
      Result.isFailure(Schema.decodeUnknownResult(SerializedResourceTypeSchema)({ ...baseTypeJson, events: [validSerializedEvent, validSerializedEvent] })),
    ).toBe(true);
  });

  test("detects event conflicts across multi-export strict-superset variants and accepts matching events", () => {
    const makeRepoWithEvents = (description: string) => ({
      ...baseRepoType,
      events: {
        "pull_request.opened": { description, payload: v.object({ number: v.number() }) },
      },
    });
    const branchId = segmentedId({
      parts: [
        { name: "owner", allowed: /^[a-z0-9-]+$/ },
        { name: "name", allowed: /^[a-z0-9._-]+$/ },
      ],
      ignoresCase: true,
      reach: "owner",
    });
    const branchType = defineResourceType({
      module: "branches",
      label: "Branches",
      description: "Git branches",
      spec: repoSpec,
      resource: repoResource,
      changes: v.object({}),
      parent: v.object({}),
      id: branchId,
      createdIn: { id: branchId, readId: branchId.fromParts, write: (_s, { parts }) => ({ owner: parts.owner, name: parts.name }) },
      listedIn: "everything",
      idAfterChanges: () => "unchanged",
      permissions: ["read"],
      requires: { create: "read", get: "read", list: "read", update: "read", remove: "read" },
      operations: {},
    });

    const matching = Result.getOrThrow(
      extract(
        {
          gitHost: defineResourceProvider({ kind: "git-host", resourceTypes: { repository: makeRepoWithEvents("PR opened") } }),
          gitHostFull: defineResourceProvider({ kind: "git-host", resourceTypes: { repository: makeRepoWithEvents("PR opened"), branch: branchType } }),
        },
        "git-host",
      ),
    );
    expect(matching.resourceTypes.map(({ events }) => Option.map(events, (list) => list.map(({ name }) => name)))).toEqual([
      Option.some(["pull_request.opened"]),
      Option.none(),
    ]);

    expect(
      extract(
        {
          gitHost: defineResourceProvider({ kind: "git-host", resourceTypes: { repository: makeRepoWithEvents("PR opened") } }),
          gitHostFull: defineResourceProvider({
            kind: "git-host",
            resourceTypes: { repository: makeRepoWithEvents("Different description"), branch: branchType },
          }),
        },
        "git-host",
      ),
    ).toEqual(
      Result.fail([
        'The main entry exports multiple ResourceProviderDefinition values, but resourceTypes.repository in "gitHost" conflicts with superset export "gitHostFull"',
      ]),
    );
  });
});

describe("permissionCapabilities", () => {
  const packageId = segmentedId({
    parts: [
      { name: "organization", allowed: /^[a-z0-9-]+$/ },
      { name: "name", allowed: /^[a-z0-9._-]+$/ },
    ],
    ignoresCase: false,
    reach: "organization",
  });

  const packageSpec = v.object({ organization: v.string(), name: v.string() });
  const packageResource = v.object({ id: v.string(), ...packageSpec.fields });

  const basePackageType = defineResourceType({
    module: "packages",
    label: "Packages",
    description: "Published packages",
    spec: packageSpec,
    resource: packageResource,
    changes: v.object({}),
    parent: v.object({}),
    id: packageId,
    createdIn: {
      id: packageId,
      readId: packageId.fromParts,
      write: (_s, { parts }) => ({ organization: parts.organization, name: parts.name }),
    },
    listedIn: "everything",
    idAfterChanges: () => "unchanged",
    permissions: ["publish", "administer"],
    requires: { create: "publish", get: "publish", list: "publish", update: "administer", remove: "administer" },
    operations: {},
  });

  const withPackage = (change: Readonly<Record<string, unknown>>) => ({
    kind: "package-registry",
    resourceTypes: { package: { ...basePackageType, ...change } },
  });

  const validCapabilities = {
    publish: ["Create new packages", "Register initial GitHub Actions trusted publishers"],
    administer: ["Update trusted publishers or visibility on existing packages", "Unpublish packages"],
  };

  test("omits permissionCapabilities in published JSON when omitted, empty, or absent on legacy pre-0.16.0 providers", () => {
    const omittedProvider = defineResourceProvider({ kind: "package-registry", resourceTypes: { package: basePackageType } });
    const manifest = Result.getOrThrow(extract({ packageRegistry: omittedProvider }, "package-registry"));
    const pkgType = Option.getOrThrow(Arr.head(manifest.resourceTypes));
    expect(pkgType.permissionCapabilities).toEqual(Option.none());

    const json = published(manifest);
    expect(json.resourceTypes.map((type) => "permissionCapabilities" in type)).toEqual([false]);
    expect(isDecodable(json)).toBe(true);

    // Explicit empty `{}` stays backward-compatible and omits the field.
    expect(extract({ packageRegistry: withPackage({ permissionCapabilities: {} }) }, "package-registry")).toEqual(Result.succeed(manifest));

    // Legacy provider object lacking the `permissionCapabilities` property altogether validates identically.
    const { permissionCapabilities: _omitted, ...legacyPackageType } = basePackageType;
    expect(extract({ packageRegistry: { kind: "package-registry", resourceTypes: { package: legacyPackageType } } }, "package-registry")).toEqual(
      Result.succeed(manifest),
    );
  });

  test("serializes and round-trips valid permissionCapabilities covering every declared permission", () => {
    const provider = defineResourceProvider({
      kind: "package-registry",
      resourceTypes: {
        package: defineResourceType({
          module: "packages",
          label: "Packages",
          description: "Published packages",
          spec: packageSpec,
          resource: packageResource,
          changes: v.object({}),
          parent: v.object({}),
          id: packageId,
          createdIn: {
            id: packageId,
            readId: packageId.fromParts,
            write: (_s, { parts }) => ({ organization: parts.organization, name: parts.name }),
          },
          listedIn: "everything",
          idAfterChanges: () => "unchanged",
          permissions: ["publish", "administer"],
          permissionCapabilities: validCapabilities,
          requires: { create: "publish", get: "publish", list: "publish", update: "administer", remove: "administer" },
          operations: {},
        }),
      },
    });

    const manifest = Result.getOrThrow(extract({ packageRegistry: provider }, "package-registry"));
    const pkgType = Option.getOrThrow(Arr.head(manifest.resourceTypes));
    expect(pkgType.permissionCapabilities).toEqual(Option.some(validCapabilities));

    const json = published(manifest);
    const jsonText = JSON.stringify(json);
    expect(jsonText).toContain('"permissionCapabilities":{"publish":["Create new packages"');
    expect(Schema.decodeUnknownSync(Schema.fromJsonString(ResourceProviderManifestSchema), { onExcessProperty: "error" })(jsonText)).toEqual(manifest);
    expect(Schema.toJsonSchemaDocument(ResourceProviderManifestSchema).schema).toBeDefined();
  });

  test("rejects invalid permissionCapabilities in validateResourceProvider", () => {
    const validate = (permissionCapabilities: unknown) => extract({ packageRegistry: withPackage({ permissionCapabilities }) }, "package-registry");
    const P = "resourceTypes.package.permissionCapabilities";
    const jsonNull: unknown = JSON.parse("null");

    expect(validate([])).toEqual(Result.fail([`${P} must be a record mapping each permission to a non-empty array of strings`]));
    expect(validate("publish")).toEqual(Result.fail([`${P} must be a record mapping each permission to a non-empty array of strings`]));
    expect(validate(jsonNull)).toEqual(Result.fail([`${P} must be a record mapping each permission to a non-empty array of strings`]));

    expect(validate({ ...validCapabilities, delete: ["Delete everything"] })).toEqual(
      Result.fail([`${P} names "delete", which is not in resourceTypes.package.permissions (publish, administer)`]),
    );

    for (const unsafeKey of ["__proto__", "constructor", "prototype"]) {
      const capabilities = Object.fromEntries([...Object.entries(validCapabilities), [unsafeKey, ["Escalated"]]]);
      expect(validate(capabilities)).toEqual(Result.fail([`${P}.${unsafeKey} cannot be a reserved Object property name`]));
    }

    expect(validate({ publish: ["Create new packages"] })).toEqual(Result.fail([`${P} is missing an entry for declared permission "administer"`]));

    expect(validate({ publish: [], administer: ["Unpublish packages"] })).toEqual(Result.fail([`${P}.publish must be a non-empty array of non-blank strings`]));

    expect(validate({ publish: ["Create new packages", "   ", "", 42], administer: ["Unpublish packages"] })).toEqual(
      Result.fail([
        `${P}.publish contains an empty or non-string capability`,
        `${P}.publish contains an empty or non-string capability`,
        `${P}.publish contains an empty or non-string capability`,
      ]),
    );

    expect(validate({ publish: "Create new packages", administer: ["Unpublish packages"] })).toEqual(
      Result.fail([`${P}.publish must be a non-empty array of non-blank strings`]),
    );
  });

  test("SerializedResourceTypeSchema validates permissionCapabilities directly on decode", () => {
    const baseProvider = defineResourceProvider({ kind: "package-registry", resourceTypes: { package: basePackageType } });
    const baseManifest = published(Result.getOrThrow(extract({ packageRegistry: baseProvider }, "package-registry")));
    const baseTypeJson = Option.getOrThrow(Arr.head(baseManifest.resourceTypes));
    const decode = (permissionCapabilities: unknown) =>
      Result.isSuccess(Schema.decodeUnknownResult(SerializedResourceTypeSchema)({ ...baseTypeJson, permissionCapabilities }));

    expect(decode(validCapabilities)).toBe(true);
    expect(decode(JSON.parse("null"))).toBe(false);
    expect(decode({})).toBe(false);
    expect(decode({ publish: ["Create new packages"] })).toBe(false);
    expect(decode({ ...validCapabilities, unknown: ["Extra"] })).toBe(false);
    expect(decode(JSON.parse('{"publish":["Create"],"administer":["Unpublish"],"__proto__":["Hack"]}'))).toBe(false);
    expect(decode({ ...validCapabilities, constructor: ["Hack"] })).toBe(false);
    expect(decode({ ...validCapabilities, prototype: ["Hack"] })).toBe(false);
    expect(decode({ publish: [], administer: ["Unpublish packages"] })).toBe(false);
    expect(decode({ publish: [""], administer: ["Unpublish packages"] })).toBe(false);
    expect(decode({ publish: ["   "], administer: ["Unpublish packages"] })).toBe(false);
    expect(decode({ publish: "Create new packages", administer: ["Unpublish packages"] })).toBe(false);
  });

  test("detects permissionCapabilities conflicts across multi-export strict-superset variants and accepts matching ones", () => {
    const scopeId = segmentedId({
      parts: [{ name: "organization", allowed: /^[a-z0-9-]+$/ }],
      ignoresCase: false,
      reach: "organization",
    });
    const scopeType = defineResourceType({
      module: "scopes",
      label: "Scopes",
      description: "Registry scopes",
      spec: v.object({ organization: v.string() }),
      resource: v.object({ id: v.string(), organization: v.string() }),
      changes: v.object({}),
      parent: v.object({}),
      id: scopeId,
      createdIn: { id: scopeId, readId: scopeId.fromParts, write: (_s, { parts }) => ({ organization: parts.organization }) },
      listedIn: "everything",
      idAfterChanges: () => "unchanged",
      permissions: ["read"],
      requires: { create: "read", get: "read", list: "read", update: "read", remove: "read" },
      operations: {},
    });

    const withCaps = (publishText: string) => ({
      ...basePackageType,
      permissionCapabilities: { publish: [publishText], administer: ["Unpublish packages"] },
    });

    const matching = Result.getOrThrow(
      extract(
        {
          packageRegistry: defineResourceProvider({ kind: "package-registry", resourceTypes: { package: withCaps("Create new packages") } }),
          packageRegistryFull: defineResourceProvider({
            kind: "package-registry",
            resourceTypes: { package: withCaps("Create new packages"), scope: scopeType },
          }),
        },
        "package-registry",
      ),
    );
    expect(matching.resourceTypes.map(({ permissionCapabilities }) => permissionCapabilities)).toEqual([
      Option.some({ publish: ["Create new packages"], administer: ["Unpublish packages"] }),
      Option.none(),
    ]);

    expect(
      extract(
        {
          packageRegistry: defineResourceProvider({ kind: "package-registry", resourceTypes: { package: withCaps("Create new packages") } }),
          packageRegistryFull: defineResourceProvider({
            kind: "package-registry",
            resourceTypes: { package: withCaps("Different description"), scope: scopeType },
          }),
        },
        "package-registry",
      ),
    ).toEqual(
      Result.fail([
        'The main entry exports multiple ResourceProviderDefinition values, but resourceTypes.package in "packageRegistry" conflicts with superset export "packageRegistryFull"',
      ]),
    );
  });
});
