import { expect, test } from "bun:test";
import { v } from "convex/values";
import { Array as Arr, Option, Result, Schema, Struct } from "effect";
import { resolve } from "node:path";
import ts from "typescript";
import tsconfig from "../../../tsconfig.json";
import {
  defineProvider,
  defineResourceProvider,
  defineResourceType,
  extractResourceProviderManifest,
  isStrictCamelCase,
  OPERATION_DEFAULTS,
  ResourceProviderManifestSchema,
  segmentedId,
  SerializedResourceTypeSchema,
  SETUP_DEFAULTS,
  toCamelCase,
  toKebabCase,
  type CamelCase,
  type CliNamesOf,
  type KebabCase,
  type StrictCamelCase,
} from "../../index";
import fixture from "./fixtures/provider-cli.json";
import workpoolFixture from "./fixtures/workpool-cli.json";

const id = segmentedId({ parts: [{ name: "name", allowed: /^[a-z0-9-]+$/ }], ignoresCase: false, reach: "name" });
const zoneId = segmentedId({ parts: [{ name: "zone", allowed: /^[a-z0-9-]+$/ }], ignoresCase: false, reach: "zone" });
const common = {
  spec: v.object({}),
  resource: v.object({ id: v.string() }),
  changes: v.object({}),
  parent: v.object({}),
  id,
  createdIn: { id, readId: () => Option.none(), write: <Spec>(spec: Spec) => spec },
  listedIn: "everything",
  idAfterChanges: () => "unchanged" as const,
  permissions: ["read", "write"],
  requires: { create: "write", get: "read", list: "read", update: "write", remove: "write" },
  operations: {},
} as const;

const recordSet = defineResourceType({
  ...common,
  module: "recordSets",
  label: "DNS record sets",
  description: "DNS records in a zone",
  spec: v.object({ zone: v.string(), ttlSeconds: v.optional(v.number()) }),
  changes: v.object({ values: v.optional(v.array(v.string())), ttlSeconds: v.optional(v.number()) }),
  parent: v.object({ zone: v.string() }),
  id: zoneId,
  createdIn: { id: zoneId, readId: zoneId.fromParts, write: (spec, { parts }) => ({ ...spec, zone: parts.zone }) },
});
const domainHost = defineResourceProvider({ kind: "domain-host", resourceTypes: { recordSet } });
const pullRequest = defineResourceType({ ...common, module: "pullRequests", label: "Pull requests", description: "Changes proposed to a repository" });
const sourceWriteAccess = {
  ...OPERATION_DEFAULTS,
  requires: "read",
  args: { repositoryImmutableId: v.string(), ownerImmutableId: v.string() },
  returns: v.object({ writable: v.boolean() }),
} as const;
const repository = defineResourceType({
  ...common,
  module: "repositories",
  label: "Repositories",
  description: "Git repositories",
  operations: { sourceWriteAccess },
});
const gitHost = defineProvider({ kind: "git-host", resourceTypes: { pullRequest, repository } });

const extract = (entry: Readonly<Record<string, unknown>>, kind: string) =>
  extractResourceProviderManifest({ packageName: `jive-resource-provider-${kind}`, maybeConfiguredKind: Option.none(), entry });
const encode = Schema.encodeSync(ResourceProviderManifestSchema);
const decode = Schema.decodeUnknownResult(ResourceProviderManifestSchema, { onExcessProperty: "error" });

test("the downstream fixtures are exactly the two published jive.resourceProvider blocks", () => {
  const manifests = [Result.getOrThrow(extract({ domainHost }, domainHost.kind)), Result.getOrThrow(extract({ gitHost }, gitHost.kind))];
  expect(manifests.map((manifest) => encode(manifest))).toEqual<typeof fixture>(fixture);
  expect(fixture.map((json) => Result.getOrThrow(decode(json)))).toEqual(manifests);

  const name: CliNamesOf<typeof gitHost>["pullRequest"]["name"] = "pull-request";
  const operation: CliNamesOf<typeof gitHost>["repository"]["actions"]["sourceWriteAccess"] = {
    name: "source-write-access",
    args: { id: "id", repositoryImmutableId: "repository-immutable-id", ownerImmutableId: "owner-immutable-id" },
  };
  const ttl: CliNamesOf<typeof domainHost>["recordSet"]["actions"]["update"]["args"]["ttlSeconds"] = "ttl-seconds";
  expect(fixture).toMatchObject([
    { resourceTypes: [{ cli: { actions: { update: { args: { ttlSeconds: ttl } } } } }] },
    { resourceTypes: [{ cli: { name } }, { cli: { actions: { sourceWriteAccess: operation } } }] },
  ]);
});

test("setup, linked resources and custom actions keep their validator and argument names", () => {
  const site = defineResourceType({
    ...common,
    module: "sites",
    label: "Sites",
    description: "Published sites",
    setup: {
      ...SETUP_DEFAULTS,
      requires: "write",
      resourceArguments: [{ argument: "sourceRepository", provider: "git-host", resourceType: "repository", optional: false }],
      args: { workflowFile: v.string() },
      returns: v.null(),
    },
    operations: {
      publishedFiles: { ...OPERATION_DEFAULTS, args: {}, requires: "read", returns: v.array(v.string()) },
      stagePreviewFiles: {
        ...OPERATION_DEFAULTS,
        requires: "write",
        args: { files: v.array(v.object({ contentBase64: v.string() })), expectedHeadSha: v.optional(v.string()) },
        returns: v.null(),
      },
    },
  });
  const staticSiteHost = defineResourceProvider({ kind: "static-site-host", resourceTypes: { site } });
  const json = encode(Result.getOrThrow(extract({ staticSiteHost }, staticSiteHost.kind)));
  expect(json.resourceTypes).toMatchObject([
    {
      cli: {
        actions: {
          setup: { name: "setup", args: { id: "id", sourceRepository: "source-repository", workflowFile: "workflow-file" } },
          publishedFiles: { name: "published-files", args: { id: "id" } },
          stagePreviewFiles: { name: "stage-preview-files", args: { id: "id", files: "files", expectedHeadSha: "expected-head-sha" } },
        },
      },
      operations: [
        { name: "publishedFiles" },
        { name: "stagePreviewFiles", args: { expectedHeadSha: { fieldType: { type: "string" }, optional: true } } },
      ],
    },
  ]);
  expect(Result.isSuccess(decode(json))).toBe(true);
});

test("strict camelCase has a reversible CLI spelling", () => {
  const name: StrictCamelCase<"ingestBatch2"> = "ingestBatch2";
  const cli: KebabCase<typeof name> = toKebabCase(name);
  const wire: CamelCase<typeof cli> = toCamelCase(cli);
  expect(cli).toBe("ingest-batch2");
  expect(wire).toBe(name);
  const legacy: CamelCase<"model-2-small"> = "model-2Small";
  expect(toCamelCase("model-2-small")).toBe(legacy);
  expect(toKebabCase(legacy)).toBe("model-2-small");
  for (const key of ["a", "v2", "recordSet", "stagePreviewFiles", "s3V2Bucket", "package"]) {
    expect(isStrictCamelCase(key)).toBe(true);
    expect(toCamelCase(toKebabCase(key))).toBe(key);
  }
});

// The compiler fixture imports the same validators and resources that the manifest tests exercise.
export { common, recordSet, repository, sourceWriteAccess };

test("TypeScript checks both declaration helpers and rejects hand-written aliases", { timeout: 30_000 }, () => {
  const rejected = [
    'defineResourceProvider({ kind: "domain-host", resourceTypes: { "record-set": recordSet } });',
    'defineProvider({ kind: "git-host", resourceTypes: { getURL: repository } });',
    'defineProvider({ kind: "git-host", resourceTypes: { repository: { ...repository, cli: { name: "repo" } } } });',
    "defineResourceType({ ...base, operations: { SourceWriteAccess: sourceWriteAccess } });",
    "defineResourceType({ ...base, operations: { check: { ...sourceWriteAccess, args: { owner_id: v.string() } } } });",
    "defineResourceType({ ...base, changes: v.object({ ttlS: v.number() }) });",
    "defineResourceType(nonInline);",
    "defineResourceType(withEvents);",
    'defineProvider({ kind: "git-host", resourceTypes: { repository: { ...repository, setup: Option.some(nonInline.setup) } } });',
    'defineProvider({ kind: "git-host", resourceTypes: { repository: { ...repository, operations: { "check-pin": sourceWriteAccess } } } });',
  ];
  // Keep each call on its own line so an error on one declaration cannot satisfy a different case.
  const lines = [
    'import { v } from "convex/values";',
    'import { Option } from "effect";',
    'import { defineProvider, defineResourceProvider, defineResourceType, SETUP_DEFAULTS, type SetupDefinition } from "../../index";',
    'import { common, recordSet, repository, sourceWriteAccess } from "./cli-names.test";',
    'const base = { ...common, module: "sites", label: "Sites", description: "Published sites" };',
    'const setup = { ...SETUP_DEFAULTS, requires: "read", resourceArguments: [], returns: v.null() } satisfies SetupDefinition<"read">;',
    'const linked = <Name extends string>(argument: Name) => ({ argument, provider: "git-host", resourceType: "repository", optional: false });',
    'const nonInline = { ...base, setup: { ...setup, resourceArguments: [linked("source_repo")] } };',
    "const withEvents = { ...base, events: {}, setup: { ...setup, args: { workflow_file: v.string() } } };",
    'const valid = { ...base, setup: { ...setup, resourceArguments: [linked("sourceRepo")] } };',
    'defineResourceProvider({ kind: "domain-host", resourceTypes: { recordSet } });',
    'defineProvider({ kind: "git-host", resourceTypes: { getUrl: repository } });',
    "defineResourceType({ ...base, operations: { sourceWriteAccess } });",
    "defineResourceType({ ...base, operations: { check: { ...sourceWriteAccess, args: { ownerId: v.string() } } } });",
    "defineResourceType({ ...base, changes: v.object({ ttlSeconds: v.number() }) });",
    "defineResourceType(valid);",
    "defineResourceType({ ...withEvents, setup: { ...setup, args: { workflowFile: v.string() } } });",
    'defineProvider({ kind: "git-host", resourceTypes: { repository: { ...repository, setup: Option.some(valid.setup) } } });',
    'defineProvider({ kind: "git-host", resourceTypes: { repository: { ...repository, operations: { checkPin: sourceWriteAccess } } } });',
    ...rejected,
  ];
  const root = resolve(import.meta.dir, "../../..");
  const { options, errors } = ts.parseJsonConfigFileContent(tsconfig, ts.sys, root);
  expect(errors).toEqual([]);
  const path = resolve(import.meta.dir, "cli-names.declarations.ts");
  const file = ts.createSourceFile(path, lines.join("\n"), ts.ScriptTarget.Latest);
  const host = ts.createCompilerHost(options);
  const program = ts.createProgram([path], options, {
    ...host,
    getSourceFile: (name, ...args) => (name === path ? file : host.getSourceFile(name, ...args)),
  });
  const failures = new Set<string>();
  for (const diagnostic of ts.getPreEmitDiagnostics(program, file)) {
    const message = ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n");
    expect(diagnostic.file === file, message).toBe(true);
    expect([2322, 2345, 2353, 2554, 2769], message).toContain(diagnostic.code);
    const start = Option.getOrThrow(Option.fromUndefinedOr(diagnostic.start));
    const { line } = file.getLineAndCharacterOfPosition(start);
    failures.add(Option.getOrThrow(Arr.get(lines, line)));
  }
  expect(failures).toEqual(new Set(rejected));
});

test.each([
  { name: "" },
  { name: "RecordSet" },
  { name: "record-set" },
  { name: "record_set" },
  { name: "recordURL" },
  { name: "recordX" },
  { name: "$name" },
  { name: "2days" },
  { name: "naïve" },
  { name: "id\n" },
])("rejects invalid declarations at build time for $name", ({ name }) => {
  expect(isStrictCamelCase(name)).toBe(false);
  const bad = { [name]: v.string() };
  for (const resourceTypes of [
    { [name]: repository },
    { repository: { ...repository, operations: { [name]: sourceWriteAccess } } },
    { repository: { ...repository, operations: { inspect: { ...sourceWriteAccess, args: bad } } } },
    { repository: { ...repository, spec: v.object(bad) } },
    { repository: { ...repository, changes: v.object(bad) } },
    { repository: { ...repository, parent: v.object(bad) } },
    { repository: { ...repository, setup: Option.some({ ...SETUP_DEFAULTS, requires: "write", resourceArguments: [], args: bad, returns: v.null() }) } },
  ]) {
    expect(Result.isFailure(extract({ gitHost: { kind: "git-host", resourceTypes } }, "git-host"))).toBe(true);
  }
});

test("a legacy binding and a new resource may not claim the same CLI target", () => {
  const agentic = { kind: "agentic", resourceTypes: { "generative-inference": repository, generativeInference: pullRequest } };
  const errors = Option.getOrThrow(Result.getFailure(extract({ agentic }, "agentic")));
  expect(errors.join("\n")).toContain('collides with resourceTypes.generative-inference on CLI name "generative-inference"');
  expect(Result.isFailure(extract({ gitHost: { kind: "git-host", resourceTypes: { "generative-inference": repository } } }, "git-host"))).toBe(true);
});

test.each([
  { flag: "id", changes: v.object({ id: v.string() }) },
  { flag: "input", changes: v.object({ input: v.string() }) },
  { flag: "connector", changes: v.object({ connector: v.string() }) },
  { flag: "workflow", changes: v.object({ workflow: v.string() }) },
  { flag: "no-enabled", changes: v.object({ noEnabled: v.string(), enabled: v.optional(v.boolean()) }) },
  { flag: "no-enabled", changes: v.object({ enabled: v.union(v.null(), v.boolean()), noEnabled: v.string() }) },
])("rejects a collision with --$flag", ({ flag, changes }) => {
  const provider = { ...domainHost, resourceTypes: { recordSet: { ...recordSet, changes } } };
  const errors = Option.getOrThrow(Result.getFailure(extract({ domainHost: provider }, "domain-host")));
  expect(errors.join("\n")).toContain(`collides with --${flag}`);
});

test("legacy manifests round trip without generated names, while partial, forged and colliding metadata fails", () => {
  const json = encode(Result.getOrThrow(extract({ gitHost }, "git-host")));
  const request = Option.getOrThrow(Arr.head(json.resourceTypes));
  const repo = Option.getOrThrow(Arr.get(json.resourceTypes, 1));
  const cli = Option.getOrThrow(Option.fromUndefinedOr(repo.cli));
  const legacy = Struct.omit(repo, ["cli"]);
  const older = { ...json, resourceTypes: [{ ...legacy, name: "repository_1" }] };
  expect(encode(Result.getOrThrow(decode(older)))).toEqual(older);
  expect(Result.isFailure(decode({ ...json, resourceTypes: [request, legacy] }))).toBe(true);
  const operation = Option.getOrThrow(Option.fromUndefinedOr(cli.actions["sourceWriteAccess"]));
  for (const invalid of [
    { ...cli, name: "repositories" },
    { ...cli, actions: {} },
    { ...cli, actions: { ...cli.actions, sourceWriteAccess: { ...operation, name: "create" } } },
    { ...cli, actions: { ...cli.actions, sourceWriteAccess: { ...operation, args: { ...operation.args, ownerImmutableId: "id" } } } },
    { ...cli, actions: { ...cli.actions, sourceWriteAccess: { ...operation, args: { ...operation.args, extra: "extra" } } } },
  ]) {
    expect(Result.isFailure(decode({ ...json, resourceTypes: [request, { ...repo, cli: invalid }] }))).toBe(true);
  }
});

const taskSpec = v.object({ pool: v.string(), taskId: v.string(), workflow: v.string(), step: v.string(), flowId: v.string() });
const task = defineResourceType({
  ...common,
  module: "tasks",
  label: "Tasks",
  description: "Queued workflow tasks",
  spec: taskSpec,
  operations: {
    enqueue: {
      ...OPERATION_DEFAULTS,
      execution: "mutation",
      requires: "write",
      authorizeOn: "createdIn",
      args: { spec: taskSpec },
      returns: v.null(),
    },
  },
});
const workpool = defineResourceProvider({ kind: "workpool", resourceTypes: { task } });

test("workpool.task create keeps workflow in JSON while --workflow selects a routing binding", () => {
  const manifest = Result.getOrThrow(extract({ workpool }, workpool.kind));
  expect(encode(manifest)).toEqual<typeof workpoolFixture>(workpoolFixture);
  expect(Result.getOrThrow(decode(workpoolFixture))).toEqual(manifest);
  const resource = Option.getOrThrow(Arr.head(manifest.resourceTypes));
  const cli = Option.getOrThrow(Option.fromUndefinedOr(resource.cli));
  const args: CliNamesOf<typeof workpool>["task"]["actions"]["create"]["args"] = { pool: "pool", taskId: "task-id", step: "step", flowId: "flow-id" };
  const create = Option.getOrThrow(Option.fromUndefinedOr(cli.actions["create"]));
  const enqueue = Option.getOrThrow(Option.fromUndefinedOr(cli.actions["enqueue"]));
  expect(create.args).toEqual(args);
  expect(enqueue.args).toEqual({ id: "id", spec: "spec" });
  expect(resource.spec).toMatchObject({ type: "object", value: { workflow: { fieldType: { type: "string" }, optional: false } } });
  type HasWorkflowFlag = "workflow" extends keyof typeof args ? true : false;
  const hasWorkflowFlag: HasWorkflowFlag = false;
  expect(Object.hasOwn(create.args, "workflow")).toBe(hasWorkflowFlag);

  const json = Option.getOrThrow(Arr.head(workpoolFixture.resourceTypes));
  const { actions } = json.cli;
  for (const flags of [
    { ...args, workflow: "workflow" },
    { ...args, workflow: "task-workflow" },
    { ...args, taskWorkflow: "task-workflow" },
  ]) {
    const forged = { ...json, cli: { ...json.cli, actions: { ...actions, create: { name: "create", args: flags } } } };
    expect(Result.isFailure(decode({ ...workpoolFixture, resourceTypes: [forged] }))).toBe(true);
  }
  expect(Result.isFailure(decode({ ...workpoolFixture, kind: "other" }))).toBe(true);
  const renamed = { ...json, name: "job", cli: { ...json.cli, name: "job" } };
  expect(Result.isFailure(decode({ ...workpoolFixture, resourceTypes: [renamed] }))).toBe(true);
});

test("the routing exception is confined to one provider, resource, action and field", () => {
  const field = v.object({ workflow: v.string() });
  for (const provider of [
    { ...workpool, kind: "other" },
    { ...workpool, resourceTypes: { job: task } },
    { ...workpool, resourceTypes: { task: { ...task, changes: field } } },
    { ...workpool, resourceTypes: { task: { ...task, parent: field } } },
    { ...workpool, resourceTypes: { task: { ...task, operations: { route: { ...sourceWriteAccess, args: field.fields } } } } },
  ]) {
    const errors = Option.getOrThrow(Result.getFailure(extract({ provider }, provider.kind)));
    expect(errors.join("\n")).toContain("collides with --workflow");
  }
  const spec = v.object({ ...taskSpec.fields, input: v.string() });
  const otherCollision = { ...workpool, resourceTypes: { task: { ...task, spec } } };
  expect(Option.getOrThrow(Result.getFailure(extract({ workpool: otherCollision }, "workpool"))).join("\n")).toContain("collides with --input");
});

test("serialized scalar CRUD inputs keep their wrapper flag and a null parent takes no flags", () => {
  const json = encode(Result.getOrThrow(extract({ domainHost }, domainHost.kind)));
  const resource = Option.getOrThrow(Arr.head(json.resourceTypes));
  const cli = Option.getOrThrow(Option.fromUndefinedOr(resource.cli));
  for (const { parent, args } of [
    { parent: { type: "null" }, args: {} },
    { parent: { type: "string" }, args: { parent: "parent" } },
  ]) {
    const actions = {
      ...cli.actions,
      create: { name: "create", args: { spec: "spec" } },
      list: { name: "list", args },
      update: { name: "update", args: { id: "id", changes: "changes" } },
    };
    const scalar = { ...resource, spec: { type: "string" }, changes: { type: "number" }, parent, cli: { ...cli, actions } };
    const input = { ...json, resourceTypes: [scalar] };
    expect(encode(Result.getOrThrow(decode(input)))).toEqual<typeof input>(input);
    for (const change of [
      { create: { name: "create", args: {} } },
      { list: { name: "list", args: parent.type === "null" ? { parent: "parent" } : {} } },
      { update: { name: "update", args: { id: "id" } } },
    ]) {
      const incorrect = { ...scalar, cli: { ...cli, actions: { ...actions, ...change } } };
      expect(Result.isFailure(decode({ ...json, resourceTypes: [incorrect] }))).toBe(true);
    }
  }
});

test("generated metadata cannot advertise a reserved operation or call argument even with matching spellings", () => {
  const json = encode(Result.getOrThrow(extract({ domainHost }, domainHost.kind)));
  const resource = Option.getOrThrow(Arr.head(json.resourceTypes));
  const cli = Option.getOrThrow(Option.fromUndefinedOr(resource.cli));
  const field = { fieldType: { type: "string" }, optional: false };
  for (const { name, args, flags } of [
    { name: "setup", args: {}, flags: {} },
    { name: "create", args: {}, flags: {} },
    { name: "inspect", args: { token: field }, flags: { token: "token" } },
    { name: "inspect", args: { spec: field }, flags: { spec: "spec" } },
    { name: "inspect", args: { immutableIds: field }, flags: { immutableIds: "immutable-ids" } },
  ]) {
    const operation = { name, args, requires: "read", returns: { type: "null" }, idArguments: [] };
    const actions = { ...cli.actions, [name]: { name, args: { id: "id", ...flags } } };
    const forged = { ...resource, operations: [operation], cli: { ...cli, actions } };
    expect(Result.isFailure(Schema.decodeUnknownResult(SerializedResourceTypeSchema)(forged))).toBe(true);
    expect(Result.isFailure(decode({ ...json, resourceTypes: [forged] }))).toBe(true);
  }
});
