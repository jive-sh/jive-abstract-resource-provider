import { describe, expect, expectTypeOf, test } from "bun:test";
import type { FunctionArgs, FunctionReference, FunctionReturnType, GenericActionCtx, GenericDataModel } from "convex/server";
import { v, type Infer } from "convex/values";
import { Option, Predicate, Record, Result } from "effect";
import type { ConnectionOperations, ResourceOperations, WorkerInvocation } from "../../index";
import { isSafeId, segmentedId, type IdFormat, type ParsedId } from "./ids";
import {
  defineProvider,
  defineResourceProvider,
  defineResourceType,
  getResourceType,
  isValidEventName,
  isWatchableOperation,
  OPERATION_DEFAULTS,
  operationExecutionOf,
  SETUP_DEFAULTS,
  setupArgValidators,
  type ComponentName,
  type ConnectorComponentApi,
  type EventDefinition,
  type EventNamesOf,
  type EventPayloadOf,
  type OperationDefinition,
  type OperationExecution,
  type PermissionCapabilities,
  type ProviderComponentApi,
  type ProviderDefinition,
  type ResourceEvent,
  type ResourceProviderDefinition,
  type ResourceRef,
  type ResourceRefOf,
  type ResourceTypeApi,
  type ResourceTypeRef,
  type SetupArgs,
} from "./provider";
import { serializeObjectField, serializePropertyValidators, serializeValidator, type SerializedValidator } from "./serializer";
import {
  ensuredOf,
  eventSchemaValidator,
  grant,
  type job,
  type noArguments,
  resourceEventValidator,
  resourceRef,
  resourceRefOf,
  serializedEvent,
  unavailable,
} from "./validators";

const bucketId = segmentedId({
  parts: [
    { name: "account", allowed: /^[a-z0-9][a-z0-9_-]{0,63}$/ },
    { name: "name", allowed: /^[a-z0-9][a-z0-9.-]{0,62}$/ },
  ],
  ignoresCase: false,
  reach: "account",
});

const bucketSpec = v.object({ account: v.string(), name: v.string() });

const objectStore = defineResourceProvider({
  kind: "object-store",
  resourceTypes: {
    bucket: defineResourceType({
      module: "buckets",
      label: "Buckets",
      description: "Object-store buckets",
      spec: bucketSpec,
      resource: v.object({ id: v.string(), ...bucketSpec.fields }),
      changes: v.object({}),
      parent: v.object({}),
      id: bucketId,
      createdIn: {
        id: bucketId,
        readId: bucketId.fromParts,
        write: (_spec, { parts }) => ({ account: parts.account, name: parts.name }),
      },
      listedIn: "everything",
      idAfterChanges: () => "unchanged",
      permissions: ["read", "write"],
      requires: { create: "write", get: "read", list: "read", update: "write", remove: "write" },
      operations: {
        getObject: {
          ...OPERATION_DEFAULTS,
          args: { key: v.string() },
          returns: v.union(v.object({ status: v.literal("ready"), url: v.string() }), unavailable),
          requires: "read",
        },
      },
    }),
  },
});

const NAME = /^[a-z0-9][a-z0-9._-]{0,213}$/;
const packageName: IdFormat<"scope" | "name"> = {
  fromParts: ({ scope, name }) => {
    if (!NAME.test(name) || (scope !== "unscoped" && !(scope.startsWith("@") && NAME.test(scope.slice(1))))) return Option.none();
    const parsed: ParsedId<"scope" | "name"> = { id: scope === "unscoped" ? name : `${scope}/${name}`, reach: scope, parts: { scope, name } };
    return isSafeId(parsed) ? Option.some(parsed) : Option.none();
  },
  parseId: (text) => {
    const parts = text.split("/");
    const maybeFirst = Option.fromUndefinedOr(parts[0]);
    if (Option.isNone(maybeFirst) || parts.length > 2) return Option.none();
    const maybeSecond = Option.fromUndefinedOr(parts[1]);
    if (Option.isNone(maybeSecond)) return packageName.fromParts({ scope: "unscoped", name: maybeFirst.value });
    return maybeFirst.value.startsWith("@") ? packageName.fromParts({ scope: maybeFirst.value, name: maybeSecond.value }) : Option.none();
  },
};

const packageAccess = v.union(v.literal("public"), v.literal("restricted"));
const packageResource = v.object({
  id: v.string(),
  name: v.string(),
  access: packageAccess,
});

const packageRegistry = defineResourceProvider({
  kind: "package-registry",
  resourceTypes: {
    package: defineResourceType({
      module: "packages",
      label: "Packages",
      description: "Packages on the registry",
      spec: v.object({ name: v.string(), access: packageAccess }),
      resource: packageResource,
      changes: v.object({ access: v.optional(packageAccess) }),
      parent: v.object({}),
      id: packageName,
      createdIn: { id: packageName, readId: ({ name }) => packageName.parseId(name), write: (spec, { id }) => ({ ...spec, name: id }) },
      listedIn: "everything",
      idAfterChanges: () => "unchanged",
      permissions: ["publish", "administer"],
      requires: { create: "publish", get: "publish", list: "publish", update: "administer", remove: "administer" },
      setup: {
        ...SETUP_DEFAULTS,
        requires: "publish",
        resourceArguments: [
          { argument: "repository", provider: "git-host", resourceType: "repository", optional: false },
          { argument: "mirror", provider: "git-host", resourceType: "repository", optional: true },
        ],
        args: {
          access: v.optional(packageAccess),
          workflowFile: v.optional(v.string()),
          environment: v.string(),
        },
        returns: ensuredOf(packageResource),
      },
      operations: {},
    }),
  },
});

// Structural fixture for the connector's dispatch boundary. The connector depends on this package.
type Context = {
  readonly organization: string;
  readonly connector: string;
  readonly connection: Option.Option<string>;
  readonly requestId: string;
  readonly reach: ReadonlyArray<string>;
  readonly method: Option.Option<string>;
  readonly receivedAt: number;
  readonly idempotencyKey: Option.Option<string>;
  readonly target:
    | { readonly kind: "resource"; readonly resourceType: string; readonly operation: string }
    | { readonly kind: "connection"; readonly action: "issue" | "schema" | "types" | "options" | "connect" }
    | { readonly kind: "events"; readonly action: "poll" | "receive" };
};

type Mapping = {
  readonly organizationUuid: string;
  readonly organizationSlug: string;
  readonly connector: string;
  readonly active: boolean;
  readonly callbackUrl: string;
  readonly callbackKeyId: string;
  readonly callbackSecretRef: string;
  readonly createdAt: number;
  readonly updatedAt: number;
};

type SideEffects = { readonly events: ReadonlyArray<unknown>; readonly projectionDeltas: ReadonlyArray<unknown> };
type Outcome =
  | { readonly status: "ok"; readonly result: unknown; readonly sideEffects: SideEffects }
  | { readonly status: "refused"; readonly reason: string; readonly sideEffects: SideEffects }
  | { readonly status: "failed"; readonly code: string; readonly retryable: boolean; readonly message: string; readonly sideEffects: SideEffects };

interface Dispatcher {
  dispatch(context: Context, args: Readonly<Record<string, unknown>>, mapping: Mapping): Promise<Outcome>;
}

describe("provider DSL", () => {
  test("defineProvider is the exact same function as defineResourceProvider", () => {
    expect(defineProvider).toBe(defineResourceProvider);
    const same: ProviderDefinition = objectStore;
    const canonical: ResourceProviderDefinition = same;
    expect(canonical.kind).toBe("object-store");
  });

  test("getResourceType finds a declared type, and none by a name the provider doesn't declare", () => {
    expect(getResourceType(objectStore, "bucket")).toEqual(Option.some(objectStore.resourceTypes.bucket));
    for (const name of ["missing", "constructor", "toString", "__proto__"]) expect(getResourceType(objectStore, name)).toEqual(Option.none());
  });

  test("connection.types keeps the Convex query contract while Worker discovery identifies the full resource definition", () => {
    type Discovery = ConnectorComponentApi<readonly [typeof objectStore], "store">["connection"]["types"];
    type Rows = Array<{ provider: string; type: string; permissions: Array<string> }>;

    expectTypeOf<ConnectionOperations["types"]["result"]>().toEqualTypeOf<Rows>();
    expectTypeOf<Discovery>().toEqualTypeOf<FunctionReference<"query", "internal", Infer<typeof noArguments>, Rows, "store">>();

    const workerResource = {
      provider: "object-store",
      resourceType: "bucket",
      label: "Buckets",
      description: "Object-store buckets",
      permissions: ["read", "write"],
    };
    expectTypeOf(workerResource).toExtend<ResourceTypeRef>();
    expectTypeOf(workerResource).not.toExtend<FunctionReturnType<Discovery>[number]>();

    const bucket = Option.getOrThrow(getResourceType(objectStore, workerResource.resourceType));
    expect(workerResource.provider).toBe(objectStore.kind);
    expect(bucket.permissions).toEqual(workerResource.permissions);
    expect(bucket.label).toBe(workerResource.label);
    expect(bucket.description).toBe(workerResource.description);
  });

  test("pinnedPermissions is kept as the type declares it, and empty where it declares none", () => {
    const { setup: _setup, ...bucket } = objectStore.resourceTypes.bucket;
    const pinning = defineResourceType({ ...bucket, pinnedPermissions: ["write"] });
    expect(pinning.pinnedPermissions).toEqual(["write"]);
    expect(Option.isNone(pinning.setup)).toBe(true);
    expect(objectStore.resourceTypes.bucket.pinnedPermissions).toEqual([]);
    expect(packageRegistry.resourceTypes.package.pinnedPermissions).toEqual([]);
  });

  test("permissionCapabilities defaults to {} when omitted and preserves declared capability lists alongside setup, events, and pinnedPermissions", () => {
    expect(objectStore.resourceTypes.bucket.permissionCapabilities).toEqual({});
    expect(packageRegistry.resourceTypes.package.permissionCapabilities).toEqual({});

    const capabilities = {
      publish: ["Create new packages", "Register initial GitHub Actions trusted publishers"],
      administer: ["Update trusted publishers or visibility on existing packages", "Unpublish packages"],
    };
    const withCapabilities = defineResourceProvider({
      kind: "package-registry",
      resourceTypes: {
        package: defineResourceType({
          module: "packages",
          label: "Packages",
          description: "Packages on the registry",
          spec: v.object({ name: v.string(), access: packageAccess }),
          resource: packageResource,
          changes: v.object({ access: v.optional(packageAccess) }),
          parent: v.object({}),
          id: packageName,
          createdIn: { id: packageName, readId: ({ name }) => packageName.parseId(name), write: (spec, { id }) => ({ ...spec, name: id }) },
          listedIn: "everything",
          idAfterChanges: () => "unchanged",
          permissions: ["publish", "administer"],
          pinnedPermissions: ["administer"],
          permissionCapabilities: capabilities,
          requires: { create: "publish", get: "publish", list: "publish", update: "administer", remove: "administer" },
          setup: {
            ...SETUP_DEFAULTS,
            requires: "publish",
            resourceArguments: [{ argument: "repository", provider: "git-host", resourceType: "repository", optional: false }],
            returns: ensuredOf(packageResource),
          },
          operations: {},
          events: {
            "package.published": {
              description: "A new package version was published",
              payload: v.object({ version: v.string() }),
            },
          },
        }),
      },
    });

    expect(withCapabilities.resourceTypes.package.permissionCapabilities).toEqual(capabilities);
    expect(withCapabilities.resourceTypes.package.pinnedPermissions).toEqual(["administer"]);
    expect(Option.isSome(withCapabilities.resourceTypes.package.setup)).toBe(true);
    expect(Object.keys(withCapabilities.resourceTypes.package.events)).toEqual(["package.published"]);

    type IsAssignable<From, To> = [From] extends [To] ? true : false;
    type Caps = PermissionCapabilities<"publish" | "administer">;
    const _completeAccepted: IsAssignable<{ readonly publish: ReadonlyArray<string>; readonly administer: ReadonlyArray<string> }, Caps> = true;
    const _partialRejected: IsAssignable<{ readonly publish: ReadonlyArray<string> }, Caps> = false;
    const _nonArrayRejected: IsAssignable<{ readonly publish: string; readonly administer: ReadonlyArray<string> }, Caps> = false;
    const _assignableToGeneric: IsAssignable<Caps, PermissionCapabilities> = true;
    expect([_completeAccepted, _partialRejected, _nonArrayRejected, _assignableToGeneric]).toEqual([true, false, false, true]);
  });

  test("an operation acts on a resource and names no other id unless it says so", () => {
    expect(objectStore.resourceTypes.bucket.operations.getObject).toMatchObject({ authorizeOn: "resource", idArguments: [], requires: "read" });
  });

  test("setup defaults to authorizeOn resource with empty args, and is Option.none when omitted", () => {
    expect(objectStore.resourceTypes.bucket.setup).toEqual(Option.none());
    expect(Option.isSome(packageRegistry.resourceTypes.package.setup)).toBe(true);
    expect(Option.map(packageRegistry.resourceTypes.package.setup, ({ authorizeOn, requires }) => ({ authorizeOn, requires }))).toEqual(
      Option.some({ authorizeOn: "resource", requires: "publish" }),
    );
  });

  test("write gets the parts of the id by name, each one text", () => {
    const { createdIn } = objectStore.resourceTypes.bucket;
    const parsed: ParsedId<"account" | "name"> = { id: "acme/logs", reach: "acme", parts: { account: "acme", name: "logs" } };
    expect(createdIn.readId({ account: "acme", name: "logs" })).toEqual(Option.some(parsed));
    expect(createdIn.write({ account: "other", name: "other" }, parsed)).toEqual({ account: "acme", name: "logs" });
  });

  test("resource calls and job credentials use the organization's connection without caller identity or grant writes", () => {
    type Api = ConnectorComponentApi<readonly [typeof objectStore, typeof packageRegistry], "store">;
    type Buckets = Api["buckets"];
    type Bucket = typeof objectStore.resourceTypes.bucket;
    type Resolve = FunctionReference<
      "action",
      "internal",
      { connection: string; organization: string; name: string },
      { status: "resolved"; immutableId: string } | { status: "not_found" } | { status: "refused"; reason: string },
      "store"
    >;

    expectTypeOf<Buckets["resolve"]>().toEqualTypeOf<Resolve>();
    expectTypeOf<Api["packages"]["resolve"]>().toEqualTypeOf<Resolve>();
    expectTypeOf<FunctionArgs<Buckets["create"]>>().toEqualTypeOf<{ connection: string; organization: string; spec: Infer<Bucket["spec"]> }>();
    expectTypeOf<FunctionArgs<Buckets["get"]>>().toEqualTypeOf<{ connection: string; organization: string; id: string }>();
    expectTypeOf<FunctionArgs<Buckets["remove"]>>().toEqualTypeOf<FunctionArgs<Buckets["get"]>>();
    expectTypeOf<FunctionArgs<Buckets["list"]>>().toEqualTypeOf<{ connection: string; organization: string; parent: Infer<Bucket["parent"]> }>();
    expectTypeOf<FunctionArgs<Buckets["update"]>>().toEqualTypeOf<{
      connection: string;
      organization: string;
      id: string;
      changes: Infer<Bucket["changes"]>;
    }>();
    expectTypeOf<Api["connection"]>().not.toHaveProperty("allow");
    expectTypeOf<FunctionArgs<Api["connection"]["issue"]>>().toEqualTypeOf<{
      connection: string;
      organization: string;
      grant: { resourceType: string; instance: string; permission: string };
      job: Infer<typeof job>;
    }>();
  });

  test("custom arguments cannot supply a caller or override either part of the connection binding", () => {
    type Bucket = typeof objectStore.resourceTypes.bucket;
    type GetObject = Bucket["operations"]["getObject"];
    type WithArgument<Key extends string> = Omit<Bucket, "operations"> & {
      operations: { getObject: GetObject & { args: Record<Key, GetObject["args"]["key"]> } };
    };
    type Args<Key extends string> = FunctionArgs<ResourceTypeApi<WithArgument<Key>, "store">["getObject"]>;

    expectTypeOf<Args<"caller">>().toBeNever();
    expectTypeOf<Args<"connection">>().toBeNever();
    expectTypeOf<Args<"organization">>().toBeNever();
    expectTypeOf<Args<"version">>().toEqualTypeOf<{ connection: string; organization: string; id: string; key: string; version: string }>();
  });

  test("Worker dispatch pairs resource keys with arguments and preserves the raw gateway outcome", () => {
    type Providers = readonly [typeof objectStore, typeof packageRegistry];
    type Worker = ConnectorComponentApi<Providers, ComponentName, Dispatcher>;
    type Store = ProviderComponentApi<typeof objectStore, ComponentName, Dispatcher>;
    type WorkerCall = Parameters<Worker["dispatch"]>;
    type StoreCall = Parameters<Store["dispatch"]>;
    type Calls = WorkerInvocation<Providers, Dispatcher>;
    type Read = Extract<Calls, { target: { resourceType: "bucket"; operation: "getObject" } }>;
    type Resolve = Extract<Calls, { target: { resourceType: "bucket"; operation: "resolve" } }>;
    type Issue = Extract<Calls, { target: { kind: "connection"; action: "issue" } }>;
    type Success<Case extends { outcome: Outcome }> = Extract<Case["outcome"], { status: "ok" }> extends { result: infer Result } ? Result : never;

    expectTypeOf<Read["execution"]>().toEqualTypeOf<"action">();
    expectTypeOf<Read["watchable"]>().toEqualTypeOf<false>();
    expectTypeOf<Success<Read>>().toEqualTypeOf<Infer<typeof objectStore.resourceTypes.bucket.operations.getObject.returns>>();
    expectTypeOf<Success<Resolve>>().toEqualTypeOf<{ status: "resolved"; immutableId: string } | { status: "not_found" }>();
    expectTypeOf<Exclude<Read["outcome"], { status: "ok" }>>().toEqualTypeOf<Exclude<Outcome, { status: "ok" }>>();
    expectTypeOf<Outcome>().not.toMatchTypeOf<Read["outcome"]>();
    expectTypeOf<Read["outcome"]["sideEffects"]>().toEqualTypeOf<SideEffects>();
    expectTypeOf<Success<Issue>>().toEqualTypeOf<Exclude<ConnectionOperations["issue"]["result"], { status: "refused" }>>();
    expectTypeOf<Extract<Calls, { target: { resourceType: "bucket"; operation: "setup" } }>>().toBeNever();
    expectTypeOf<Extract<Calls, { target: { kind: "connection" } }>["target"]["action"]>().toEqualTypeOf<"issue">();
    expectTypeOf<ProviderComponentApi<typeof objectStore, "store">>().not.toHaveProperty("dispatch");
    expectTypeOf<FunctionReference<"action">>().not.toExtend<Dispatcher>();

    const checkDispatch = (raw: Dispatcher, context: Context, mapping: Mapping, pipelineJob: Infer<typeof job>) => {
      const worker: Worker = raw;
      const store: Store = raw;
      const target = { kind: "resource", resourceType: "bucket", operation: "getObject" } as const;
      const args = { id: "acme/logs", key: "build.log" };
      const fromArgs = store.dispatch({ ...context, target }, { ...args, connection: "store-1" }, mapping);
      expectTypeOf(fromArgs).toEqualTypeOf<Promise<Outcome>>();
      expectTypeOf<[Context & { readonly target: typeof target }, typeof args, Mapping]>().not.toExtend<WorkerCall>();
      if (Option.isNone(context.connection)) return;
      const bound = { ...context, connection: context.connection };
      const read = { ...bound, target };
      const resolve = { ...bound, target: { ...target, operation: "resolve" } } as const;
      const setup = { ...bound, target: { kind: "resource", resourceType: "package", operation: "setup" } } as const;
      const issue = { ...bound, target: { kind: "connection", action: "issue" } } as const;
      const repository = { provider: "git-host", resourceType: "repository", id: "acme/site" } as const;
      const linked = { id: "@acme/site", environment: "production", repository };
      const jobGrant = { resourceType: "package", instance: linked.id, permission: "publish" };
      expectTypeOf(worker.dispatch(read, args, mapping)).toEqualTypeOf<Promise<Outcome>>();
      expectTypeOf(worker.dispatch(resolve, { name: "acme/logs" }, mapping)).toEqualTypeOf<Promise<Outcome>>();
      expectTypeOf(worker.dispatch(setup, linked, mapping)).toEqualTypeOf<Promise<Outcome>>();
      expectTypeOf(worker.dispatch(issue, { grant: jobGrant, job: pipelineJob }, mapping)).toEqualTypeOf<Promise<Outcome>>();
      type WrongModuleTarget = { readonly kind: "resource"; readonly resourceType: "buckets"; readonly operation: "getObject" };
      type WrongProviderLinked = Omit<typeof linked, "repository"> & {
        readonly repository: Omit<typeof repository, "provider"> & { readonly provider: "object-store" };
      };
      type AllowTarget = { readonly kind: "connection"; readonly action: "allow" };
      type AllowContext = Omit<typeof bound, "target"> & { readonly target: AllowTarget };
      type AllowArgs = { readonly grant: typeof jobGrant; readonly job: Infer<typeof job> };
      expectTypeOf<[typeof setup, typeof linked, Mapping]>().not.toExtend<StoreCall>();
      expectTypeOf<[Omit<typeof bound, "target"> & { readonly target: WrongModuleTarget }, typeof args, Mapping]>().not.toExtend<WorkerCall>();
      expectTypeOf<[typeof resolve, typeof args, Mapping]>().not.toExtend<WorkerCall>();
      expectTypeOf<[typeof read, { readonly id: string }, Mapping]>().not.toExtend<WorkerCall>();
      expectTypeOf<[typeof setup, WrongProviderLinked, Mapping]>().not.toExtend<WorkerCall>();
      expectTypeOf<[typeof read, typeof args & { readonly organization: string }, Mapping]>().not.toExtend<WorkerCall>();
      expectTypeOf<[typeof read, typeof args & { readonly caller: string }, Mapping]>().not.toExtend<WorkerCall>();
      expectTypeOf<[typeof read, typeof args]>().not.toExtend<WorkerCall>();
      expectTypeOf<[typeof issue, { readonly job: Infer<typeof job> }, Mapping]>().not.toExtend<WorkerCall>();
      expectTypeOf<[AllowContext, AllowArgs, Mapping]>().not.toExtend<WorkerCall>();
    };
    expectTypeOf(checkDispatch).toBeFunction();
  });

  test("ProviderComponentApi and ConnectorComponentApi derive typed modules, omit setup when undeclared, and type setup when declared", () => {
    type StoreApi = ProviderComponentApi<typeof objectStore>;
    type MultiApi = ConnectorComponentApi<readonly [typeof objectStore, typeof packageRegistry]>;
    type RegistryApi = ProviderComponentApi<typeof packageRegistry>;
    type GetObjectReturn = Infer<typeof objectStore.resourceTypes.bucket.operations.getObject.returns>;

    type BucketHasSetup = "setup" extends keyof StoreApi["buckets"] ? true : false;
    type PackageHasSetup = "setup" extends keyof RegistryApi["packages"] ? true : false;
    type ConnectionHasOffers = "offers" extends keyof StoreApi["connection"] ? true : false;
    const _bucketHasSetup: BucketHasSetup = false;
    const _packageHasSetup: PackageHasSetup = true;
    const _connectionHasOffers: ConnectionHasOffers = false;

    type PackageSetup = typeof packageRegistry.resourceTypes.package.setup extends Option.Option<infer Setup> ? Setup : never;
    type PackageSetupArgs = SetupArgs<PackageSetup>;
    const _sampleSetupArgs: PackageSetupArgs = {
      repository: {
        provider: "git-host",
        resourceType: "repository",
        id: "jive-sh/jive",
        system: "github",
        parts: { organization: "jive-sh", name: "jive" },
        immutableId: "123456789",
      },
      environment: "latest",
      workflowFile: "pipeline.yml",
    };
    const _sampleSetupArgsWithoutImmutableId: PackageSetupArgs = {
      repository: {
        provider: "git-host",
        resourceType: "repository",
        id: "jive-sh/jive",
      },
      environment: "latest",
    };

    type IsAssignable<From, To> = [From] extends [To] ? true : false;
    type RepoRef = ResourceRefOf<"git-host", "repository">;
    const _refAcceptsWithoutImmutableId: IsAssignable<{ provider: string; resourceType: string; id: string }, ResourceRef> = true;
    const _refAcceptsWithImmutableId: IsAssignable<{ provider: string; resourceType: string; id: string; immutableId: string }, ResourceRef> = true;
    const _refRejectsNumberImmutableId: IsAssignable<{ provider: string; resourceType: string; id: string; immutableId: number }, ResourceRef> = false;
    const _refRejectsBooleanImmutableId: IsAssignable<{ provider: string; resourceType: string; id: string; immutableId: boolean }, ResourceRef> = false;
    const _refOfAcceptsWithoutImmutableId: IsAssignable<{ provider: "git-host"; resourceType: "repository"; id: string }, RepoRef> = true;
    const _refOfAcceptsWithImmutableId: IsAssignable<{ provider: "git-host"; resourceType: "repository"; id: string; immutableId: string }, RepoRef> = true;
    const _refOfRejectsNumberImmutableId: IsAssignable<{ provider: "git-host"; resourceType: "repository"; id: string; immutableId: number }, RepoRef> = false;
    const _refOfRejectsBooleanImmutableId: IsAssignable<{ provider: "git-host"; resourceType: "repository"; id: string; immutableId: boolean }, RepoRef> =
      false;
    const _setupArgsIncludesOptionalStringImmutableId: IsAssignable<string, NonNullable<PackageSetupArgs["repository"]["immutableId"]>> = true;
    const _setupArgsImmutableIdIsOnlyString: IsAssignable<NonNullable<PackageSetupArgs["repository"]["immutableId"]>, string> = true;
    const _setupArgsRejectsNonStringImmutableId: IsAssignable<
      { repository: { provider: "git-host"; resourceType: "repository"; id: string; immutableId: number }; environment: string },
      PackageSetupArgs
    > = false;
    const _setupArgsMirrorIncludesOptionalImmutableId: IsAssignable<
      {
        repository: { provider: "git-host"; resourceType: "repository"; id: string };
        mirror: { provider: "git-host"; resourceType: "repository"; id: string; immutableId: string };
        environment: string;
      },
      PackageSetupArgs
    > = true;
    const _setupArgsMirrorRejectsNonStringImmutableId: IsAssignable<
      {
        repository: { provider: "git-host"; resourceType: "repository"; id: string };
        mirror: { provider: "git-host"; resourceType: "repository"; id: string; immutableId: number };
        environment: string;
      },
      PackageSetupArgs
    > = false;

    const generatedSetupArgs = v.object({
      connection: v.string(),
      organization: v.string(),
      id: v.string(),
      repository: resourceRefOf("git-host", "repository"),
      mirror: v.optional(resourceRefOf("git-host", "repository")),
      access: v.optional(packageAccess),
      workflowFile: v.optional(v.string()),
      environment: v.string(),
    });
    type GeneratedSetupRef = FunctionReference<
      "action",
      "internal",
      Infer<typeof generatedSetupArgs>,
      Infer<ReturnType<typeof ensuredOf<typeof packageResource>>>,
      ComponentName
    >;
    expectTypeOf<RegistryApi["packages"]["setup"]>().toEqualTypeOf<GeneratedSetupRef>();
    const _assertMultiSetup = (ref: MultiApi["packages"]["setup"]): RegistryApi["packages"]["setup"] => ref;

    const _assertModules: keyof StoreApi = "buckets";
    const _assertConnection: keyof MultiApi = "connection";
    const _assertReturn: GetObjectReturn = { status: "ready", url: "https://example.com" };
    const _assertGenericRef: ResourceRef = _sampleSetupArgs.repository;

    expect(_bucketHasSetup).toBe(false);
    expect(_packageHasSetup).toBe(true);
    expect(_connectionHasOffers).toBe(false);
    expect(_assertModules).toBe("buckets");
    expect(_assertConnection).toBe("connection");
    expect(_assertReturn.status).toBe("ready");
    expect(_assertGenericRef.provider).toBe("git-host");
    expect(_sampleSetupArgsWithoutImmutableId.repository.id).toBe("jive-sh/jive");
    expect([
      _refAcceptsWithoutImmutableId,
      _refAcceptsWithImmutableId,
      _refOfAcceptsWithoutImmutableId,
      _refOfAcceptsWithImmutableId,
      _setupArgsIncludesOptionalStringImmutableId,
      _setupArgsImmutableIdIsOnlyString,
      _setupArgsMirrorIncludesOptionalImmutableId,
    ]).toEqual([true, true, true, true, true, true, true]);
    expect([
      _refRejectsNumberImmutableId,
      _refRejectsBooleanImmutableId,
      _refOfRejectsNumberImmutableId,
      _refOfRejectsBooleanImmutableId,
      _setupArgsRejectsNonStringImmutableId,
      _setupArgsMirrorRejectsNonStringImmutableId,
    ]).toEqual([false, false, false, false, false, false]);
    expect(generatedSetupArgs.kind).toBe("object");
    expect(typeof _assertMultiSetup).toBe("function");
  });

  test("omits caller and offer validators from the public API", async () => {
    const publicExports: Record<string, unknown> = await import("../../index");
    const validatorExports: Record<string, unknown> = await import("./validators");
    expect(Record.has(publicExports, "caller")).toBe(false);
    expect(Record.has(validatorExports, "caller")).toBe(false);
    expect(Record.has(publicExports, "offer")).toBe(false);
    expect(Record.has(validatorExports, "offer")).toBe(false);
  });

  /** Evaluates a serialized Convex validator against a runtime value (object, record, string, literal). */
  const matchesValidatorJson = (validator: SerializedValidator, value: unknown): boolean => {
    switch (validator.type) {
      case "string":
        return typeof value === "string";
      case "literal":
        return Option.exists(Option.fromNullOr(validator.value), (expected) => value === expected);
      case "record": {
        if (!Predicate.isObject(value) || Array.isArray(value)) return false;
        return Object.entries(value).every(([, entry]) => matchesValidatorJson(validator.values.fieldType, entry));
      }
      case "object": {
        if (!Predicate.isObject(value) || Array.isArray(value)) return false;
        const allowedKeys = new Set(Object.keys(validator.value));
        for (const key of Object.keys(value)) {
          if (!allowedKeys.has(key)) return false;
        }
        for (const [key, field] of Object.entries(validator.value)) {
          const maybePresent = Record.get(value, key);
          if (Option.isNone(maybePresent)) {
            if (!field.optional) return false;
            continue;
          }
          if (!matchesValidatorJson(field.fieldType, maybePresent.value)) return false;
        }
        return true;
      }
      default:
        return false;
    }
  };

  test("resourceRef, resourceRefOf, and setupArgValidators build canonical Convex validators with optional immutableId", () => {
    const serializedResourceRef = Result.getOrThrow(serializeValidator(resourceRef, "resourceRef"));
    expect(serializedResourceRef).toEqual({
      type: "object",
      value: {
        provider: { fieldType: { type: "string" }, optional: false },
        resourceType: { fieldType: { type: "string" }, optional: false },
        id: { fieldType: { type: "string" }, optional: false },
        system: { fieldType: { type: "string" }, optional: true },
        parts: {
          fieldType: {
            type: "record",
            keys: { type: "string" },
            values: { fieldType: { type: "string" }, optional: false },
          },
          optional: true,
        },
        immutableId: { fieldType: { type: "string" }, optional: true },
      },
    });

    const repoRefValidator = resourceRefOf("git-host", "repository");
    const serializedRepoRef = Result.getOrThrow(serializeValidator(repoRefValidator, "repoRef"));
    expect(serializedRepoRef).toEqual({
      type: "object",
      value: {
        provider: { fieldType: { type: "literal", value: "git-host" }, optional: false },
        resourceType: { fieldType: { type: "literal", value: "repository" }, optional: false },
        id: { fieldType: { type: "string" }, optional: false },
        system: { fieldType: { type: "string" }, optional: true },
        parts: {
          fieldType: {
            type: "record",
            keys: { type: "string" },
            values: { fieldType: { type: "string" }, optional: false },
          },
          optional: true,
        },
        immutableId: { fieldType: { type: "string" }, optional: true },
      },
    });

    // Matches grant.immutableId's exact validator shape (`v.optional(v.string())`).
    const grantImmutableId = Result.getOrThrow(serializeObjectField(grant.fields.immutableId, "grant.immutableId"));
    expect(Result.getOrThrow(serializeObjectField(resourceRef.fields.immutableId, "resourceRef.immutableId"))).toEqual(grantImmutableId);
    expect(Result.getOrThrow(serializeObjectField(repoRefValidator.fields.immutableId, "repoRef.immutableId"))).toEqual(grantImmutableId);

    const baseRef = { provider: "git-host", resourceType: "repository", id: "jive-sh/jive" };
    const withImmutableId = { ...baseRef, immutableId: "123456789" };
    const withAllOptionalFields = { ...withImmutableId, system: "github", parts: { organization: "jive-sh", name: "jive" } };
    const withNullImmutableId: unknown = JSON.parse('{"provider":"git-host","resourceType":"repository","id":"jive-sh/jive","immutableId":null}');
    const invalidImmutableIdCases: ReadonlyArray<{ readonly label: string; readonly value: unknown }> = [
      { label: "number", value: { ...baseRef, immutableId: 123456789 } },
      { label: "boolean", value: { ...baseRef, immutableId: true } },
      { label: "object", value: { ...baseRef, immutableId: { id: "123" } } },
      { label: "array", value: { ...baseRef, immutableId: ["123"] } },
      { label: "null", value: withNullImmutableId },
    ];

    for (const validator of [serializedResourceRef, serializedRepoRef]) {
      expect(matchesValidatorJson(validator, baseRef)).toBe(true);
      expect(matchesValidatorJson(validator, withImmutableId)).toBe(true);
      expect(matchesValidatorJson(validator, withAllOptionalFields)).toBe(true);
      for (const { value } of invalidImmutableIdCases) {
        expect(matchesValidatorJson(validator, value)).toBe(false);
      }
    }

    const setup = Option.getOrThrow(packageRegistry.resourceTypes.package.setup);
    const setupValidators = setupArgValidators(setup);
    const serialized = Result.getOrThrow(serializePropertyValidators(setupValidators, "setup.args"));
    expect(Object.keys(serialized).sort()).toEqual(["access", "environment", "mirror", "repository", "workflowFile"]);
    expect(serialized).toMatchObject({
      repository: { optional: false, fieldType: serializedRepoRef },
      mirror: { optional: true, fieldType: serializedRepoRef },
      environment: { optional: false },
      workflowFile: { optional: true },
    });
  });

  test("operation execution defaults to action and derives matching FunctionReference kinds for action, mutation, and query", () => {
    const workpool = defineResourceProvider({
      kind: "workpool",
      resourceTypes: {
        task: defineResourceType({
          module: "tasks",
          label: "Tasks",
          description: "Workpool tasks",
          spec: v.object({ account: v.string(), name: v.string() }),
          resource: v.object({ id: v.string() }),
          changes: v.object({}),
          parent: v.object({}),
          id: bucketId,
          createdIn: { id: bucketId, readId: bucketId.fromParts, write: (_spec, { parts }) => ({ account: parts.account, name: parts.name }) },
          listedIn: "everything",
          idAfterChanges: () => "unchanged",
          permissions: ["read", "write"],
          requires: { create: "write", get: "read", list: "read", update: "write", remove: "write" },
          operations: {
            legacyOp: { ...OPERATION_DEFAULTS, args: {}, returns: v.null(), requires: "read" },
            explicitAction: { ...OPERATION_DEFAULTS, execution: "action", args: {}, returns: v.null(), requires: "read" },
            claim: { ...OPERATION_DEFAULTS, execution: "mutation", args: { leaseMs: v.number() }, returns: v.object({ ok: v.boolean() }), requires: "write" },
            inspect: { ...OPERATION_DEFAULTS, execution: "query", args: {}, returns: v.object({ state: v.string() }), requires: "read" },
            watch: {
              ...OPERATION_DEFAULTS,
              execution: "query",
              watchable: true,
              args: { limit: v.number() },
              returns: v.array(v.string()),
              requires: "read",
            },
            peek: {
              ...OPERATION_DEFAULTS,
              execution: "query",
              watchable: false,
              args: {},
              returns: v.null(),
              requires: "read",
            },
          },
        }),
      },
    });

    const ops = workpool.resourceTypes.task.operations;
    const executions: ReadonlyArray<OperationExecution> = [
      operationExecutionOf(ops.legacyOp),
      operationExecutionOf(ops.explicitAction),
      operationExecutionOf(ops.claim),
      operationExecutionOf(ops.inspect),
      operationExecutionOf(ops.watch),
      operationExecutionOf(ops.peek),
    ];
    expect(executions).toEqual(["action", "action", "mutation", "query", "query", "query"]);
    expect([
      isWatchableOperation(ops.legacyOp),
      isWatchableOperation(ops.explicitAction),
      isWatchableOperation(ops.claim),
      isWatchableOperation(ops.inspect),
      isWatchableOperation(ops.watch),
      isWatchableOperation(ops.peek),
    ]).toEqual([false, false, false, false, true, false]);

    type Api = ProviderComponentApi<typeof workpool>;
    type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
    type Common = { connection: string; organization: string; id: string };
    type Refused = { status: "refused"; reason: string };

    type Task = ResourceOperations<typeof workpool.resourceTypes.task>;
    type Calls = WorkerInvocation<readonly [typeof workpool], Dispatcher>;
    type Claim = Extract<Calls, { target: { resourceType: "task"; operation: "claim" } }>;
    type Watch = Extract<Calls, { target: { resourceType: "task"; operation: "watch" } }>;
    expectTypeOf<Task["claim"]["args"]>().toEqualTypeOf<FunctionArgs<Api["tasks"]["claim"]>>();
    expectTypeOf<Task["watch"]["result"]>().toEqualTypeOf<FunctionReturnType<Api["tasks"]["watch"]>>();
    expectTypeOf<Claim["execution"]>().toEqualTypeOf<"mutation">();
    expectTypeOf<Watch["execution"]>().toEqualTypeOf<"query">();
    expectTypeOf<Watch["watchable"]>().toEqualTypeOf<true>();
    expectTypeOf<Task["peek"]["watchable"]>().toEqualTypeOf<false>();
    expectTypeOf<Extract<Claim["outcome"], { status: "ok" }>["result"]>().toEqualTypeOf<{ ok: boolean }>();

    const checkInvocation = (ctx: GenericActionCtx<GenericDataModel>, api: Api) => {
      const args = { organization: "acme", connection: "workpool", id: "task-1" };
      const claim = ctx.runMutation(api.tasks.claim, { ...args, leaseMs: 5000 });
      const watch = ctx.runQuery(api.tasks.watch, { ...args, limit: 10 });
      const resolve = ctx.runAction(api.tasks.resolve, { organization: "acme", connection: "workpool", name: "task-1" });
      expectTypeOf(claim).toEqualTypeOf<Promise<{ ok: boolean } | Refused>>();
      expectTypeOf(watch).toEqualTypeOf<Promise<Array<string> | Refused>>();
      expectTypeOf(resolve).toEqualTypeOf<Promise<Task["resolve"]["result"]>>();
      expectTypeOf<Api["tasks"]["claim"]>().not.toExtend<Parameters<typeof ctx.runQuery>[0]>();
      expectTypeOf<Api["tasks"]["watch"]>().not.toExtend<Parameters<typeof ctx.runAction>[0]>();
      expectTypeOf<{ connection: string; id: string; leaseMs: number }>().not.toExtend<FunctionArgs<Api["tasks"]["claim"]>>();
      expectTypeOf<{ organization: string; connection: string; id: string; leaseMs: string }>().not.toExtend<FunctionArgs<Api["tasks"]["claim"]>>();
    };
    expectTypeOf(checkInvocation).toBeFunction();

    const _legacyIsAction: Equal<
      Api["tasks"]["legacyOp"],
      FunctionReference<"action", "internal", Common, Infer<ReturnType<typeof v.null>> | Refused, ComponentName>
    > = true;
    const _explicitIsAction: Equal<
      Api["tasks"]["explicitAction"],
      FunctionReference<"action", "internal", Common, Infer<ReturnType<typeof v.null>> | Refused, ComponentName>
    > = true;
    const _claimIsMutation: Equal<
      Api["tasks"]["claim"],
      FunctionReference<
        "mutation",
        "internal",
        { connection: string; organization: string; id: string; leaseMs: number },
        { ok: boolean } | Refused,
        ComponentName
      >
    > = true;
    const _inspectIsQuery: Equal<Api["tasks"]["inspect"], FunctionReference<"query", "internal", Common, { state: string } | Refused, ComponentName>> = true;
    const _watchIsQuery: Equal<
      Api["tasks"]["watch"],
      FunctionReference<"query", "internal", { connection: string; organization: string; id: string; limit: number }, Array<string> | Refused, ComponentName>
    > = true;

    expect([_legacyIsAction, _explicitIsAction, _claimIsMutation, _inspectIsQuery, _watchIsQuery]).toEqual([true, true, true, true, true]);
  });

  test("defineResourceType rejects invalid execution values and watchable on non-query operations at definition time", () => {
    const isAny = <A>(_v: unknown): _v is A => true;
    const rawOp = (op: Record<string, unknown>): OperationDefinition<"read"> => {
      if (isAny<OperationDefinition<"read">>(op)) return op;
      throw new Error("unreachable");
    };
    const defineWith = (op: Record<string, unknown>) =>
      defineResourceType({
        module: "tasks",
        label: "Tasks",
        description: "Tasks",
        spec: bucketSpec,
        resource: v.object({ id: v.string() }),
        changes: v.object({}),
        parent: v.object({}),
        id: bucketId,
        createdIn: { id: bucketId, readId: bucketId.fromParts, write: (_s, { parts }) => ({ account: parts.account, name: parts.name }) },
        listedIn: "everything",
        idAfterChanges: () => "unchanged",
        permissions: ["read"],
        requires: { create: "read", get: "read", list: "read", update: "read", remove: "read" },
        operations: { bad: { ...rawOp({ ...OPERATION_DEFAULTS, args: {}, returns: v.null(), requires: "read", ...op }), args: {} } },
      });

    expect(() => defineWith({ watchable: true })).toThrow('sets watchable, which is only allowed when execution is "query" (got "action")');
    expect(() => defineWith({ watchable: false })).toThrow('sets watchable, which is only allowed when execution is "query" (got "action")');
    expect(() => defineWith({ execution: "action", watchable: true })).toThrow(
      'sets watchable, which is only allowed when execution is "query" (got "action")',
    );
    expect(() => defineWith({ execution: "mutation", watchable: true })).toThrow(
      'sets watchable, which is only allowed when execution is "query" (got "mutation")',
    );
    expect(() => defineWith({ execution: "mutation", watchable: false })).toThrow(
      'sets watchable, which is only allowed when execution is "query" (got "mutation")',
    );
    expect(() => defineWith({ execution: "query", watchable: "yes" })).toThrow("has non-boolean watchable");
    expect(() => defineWith({ execution: "http" })).toThrow('has invalid execution "http": expected "action", "mutation", or "query"');
  });

  test("defineResourceType defaults events to {} when omitted and preserves typed EventNamesOf and EventPayloadOf when declared", () => {
    // Existing providers omitting `events` default to `{}` with `EventNamesOf` equal to `never`.
    expect(objectStore.resourceTypes.bucket.events).toEqual({});
    expect(packageRegistry.resourceTypes.package.events).toEqual({});

    type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
    type BucketEventNames = EventNamesOf<typeof objectStore.resourceTypes.bucket>;
    type PackageEventNames = EventNamesOf<typeof packageRegistry.resourceTypes.package>;
    const _bucketHasNoEvents: Equal<BucketEventNames, never> = true;
    const _packageHasNoEvents: Equal<PackageEventNames, never> = true;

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
    const openedPayload = v.object({
      number: v.number(),
      title: v.string(),
      headSha: v.string(),
      draft: v.optional(v.boolean()),
    });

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
          events: {
            "pull_request.opened": {
              description: "A pull request was opened",
              payload: openedPayload,
            },
            "pull_request.synchronize": {
              description: "New commits were pushed to an open pull request",
              payload: v.object({
                number: v.number(),
                beforeSha: v.string(),
                afterSha: v.string(),
              }),
            },
            comment: {
              description: "A comment was posted",
              payload: v.object({ body: v.string(), author: v.string() }),
            },
          },
        }),
        packageWithSetupAndEvents: defineResourceType({
          module: "packages",
          label: "Packages",
          description: "Packages with both setup and events",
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
          setup: {
            ...SETUP_DEFAULTS,
            requires: "write",
            resourceArguments: [{ argument: "repository", provider: "git-host", resourceType: "repository", optional: false }],
            returns: ensuredOf(repoResource),
          },
          operations: {},
          events: {
            "release.published": {
              description: "A release was published",
              payload: v.object({ tag: v.string() }),
            },
          },
        }),
      },
    });

    const repoType = gitHost.resourceTypes.repository;
    const pkgType = gitHost.resourceTypes.packageWithSetupAndEvents;
    expect(Object.keys(repoType.events)).toEqual(["pull_request.opened", "pull_request.synchronize", "comment"]);
    expect(Object.keys(pkgType.events)).toEqual(["release.published"]);
    expect(Option.isSome(pkgType.setup)).toBe(true);

    type RepoEventNames = EventNamesOf<typeof repoType>;
    type OpenedPayload = EventPayloadOf<typeof repoType, "pull_request.opened">;
    type SyncPayload = EventPayloadOf<typeof repoType, "pull_request.synchronize">;
    type CommentPayload = EventPayloadOf<typeof repoType, "comment">;
    type PkgEventNames = EventNamesOf<typeof pkgType>;
    type ReleasePayload = EventPayloadOf<typeof pkgType, "release.published">;

    const _repoNamesMatch: Equal<RepoEventNames, "pull_request.opened" | "pull_request.synchronize" | "comment"> = true;
    const _openedMatches: Equal<OpenedPayload, Infer<typeof openedPayload>> = true;
    const _syncMatches: Equal<SyncPayload, { number: number; beforeSha: string; afterSha: string }> = true;
    const _commentMatches: Equal<CommentPayload, { body: string; author: string }> = true;
    const _pkgNamesMatch: Equal<PkgEventNames, "release.published"> = true;
    const _releaseMatches: Equal<ReleasePayload, { tag: string }> = true;

    const sampleEvent: ResourceEvent<OpenedPayload> = {
      provider: "git-host",
      resourceType: "repository",
      instance: "jive-sh/jive",
      eventType: "pull_request.opened",
      eventId: "evt_123",
      occurredAt: 1_700_000_000_000,
      payload: { number: 42, title: "Add typed events", headSha: "abc123" },
    };
    const genericEvent: ResourceEvent = sampleEvent;

    expect([_bucketHasNoEvents, _packageHasNoEvents, _repoNamesMatch, _openedMatches, _syncMatches, _commentMatches, _pkgNamesMatch, _releaseMatches]).toEqual([
      true,
      true,
      true,
      true,
      true,
      true,
      true,
      true,
    ]);
    expect(genericEvent.eventType).toBe("pull_request.opened");
    expect(sampleEvent.payload.number).toBe(42);
  });

  test("defineResourceType validates event names and rejects empty, whitespace, malformed, and prototype names", () => {
    const validEvent: EventDefinition = { description: "An event", payload: v.object({ id: v.string() }) };
    const defineWithEvents = (events: Readonly<Record<string, EventDefinition>>) =>
      defineResourceType({
        module: "buckets",
        label: "Buckets",
        description: "Buckets",
        spec: bucketSpec,
        resource: v.object({ id: v.string() }),
        changes: v.object({}),
        parent: v.object({}),
        id: bucketId,
        createdIn: { id: bucketId, readId: bucketId.fromParts, write: (_s, { parts }) => ({ account: parts.account, name: parts.name }) },
        listedIn: "everything",
        idAfterChanges: () => "unchanged",
        permissions: ["read"],
        requires: { create: "read", get: "read", list: "read", update: "read", remove: "read" },
        operations: {},
        events,
      });

    for (const validName of ["comment", "pull_request.opened", "pull_request.synchronize", "check-run.completed", "v2.issue_comment.created"]) {
      expect(isValidEventName(validName)).toBe(true);
      expect(Object.keys(defineWithEvents({ [validName]: validEvent }).events)).toEqual([validName]);
    }

    for (const invalidName of [
      "",
      " ",
      "  ",
      "pull request",
      "pull_request. opened",
      "pull_request.opened ",
      " pull_request.opened",
      "comment\n",
      "comment\t1",
      ".opened",
      "opened.",
      "pull_request..opened",
      "pull_request/opened",
      "pull_request*",
      "__proto__",
      "constructor",
      "prototype",
    ]) {
      expect(isValidEventName(invalidName)).toBe(false);
      const eventsMap: Readonly<Record<string, EventDefinition>> = Object.fromEntries([[invalidName, validEvent]]);
      expect(() => defineWithEvents(eventsMap)).toThrow("has invalid name");
    }
  });

  test("resourceEventValidator, eventSchemaValidator, and serializedEvent produce canonical Convex validators", () => {
    expect(serializedEvent).toBe(eventSchemaValidator);

    const serializedResourceEvent = Result.getOrThrow(serializeValidator(resourceEventValidator, "resourceEventValidator"));
    expect(serializedResourceEvent).toEqual({
      type: "object",
      value: {
        provider: { fieldType: { type: "string" }, optional: false },
        resourceType: { fieldType: { type: "string" }, optional: false },
        instance: { fieldType: { type: "string" }, optional: false },
        eventType: { fieldType: { type: "string" }, optional: false },
        eventId: { fieldType: { type: "string" }, optional: false },
        occurredAt: { fieldType: { type: "number" }, optional: false },
        payload: {
          fieldType: {
            type: "record",
            keys: { type: "string" },
            values: { fieldType: { type: "any" }, optional: false },
          },
          optional: false,
        },
      },
    });

    const serializedEventSchema = Result.getOrThrow(serializeValidator(eventSchemaValidator, "eventSchemaValidator"));
    expect(serializedEventSchema).toEqual({
      type: "object",
      value: {
        name: { fieldType: { type: "string" }, optional: false },
        description: { fieldType: { type: "string" }, optional: false },
        payload: { fieldType: { type: "any" }, optional: false },
      },
    });
  });
});
