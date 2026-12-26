import { describe, expect, test } from "bun:test";
import type { FunctionReference } from "convex/server";
import { v, type Infer } from "convex/values";
import { Option, Result } from "effect";
import { isSafeId, segmentedId, type IdFormat, type ParsedId } from "./ids";
import {
  defineProvider,
  defineResourceProvider,
  defineResourceType,
  getResourceType,
  OPERATION_DEFAULTS,
  SETUP_DEFAULTS,
  setupArgValidators,
  type ComponentName,
  type ConnectorComponentApi,
  type ProviderComponentApi,
  type ProviderDefinition,
  type ResourceProviderDefinition,
  type ResourceRef,
  type SetupArgs,
} from "./provider";
import { serializePropertyValidators, serializeValidator } from "./serializer";
import { ensuredOf, resourceRef, resourceRefOf, unavailable } from "./validators";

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

  test("ProviderComponentApi and ConnectorComponentApi derive typed modules, omit setup when undeclared, and type setup when declared", () => {
    type StoreApi = ProviderComponentApi<typeof objectStore>;
    type MultiApi = ConnectorComponentApi<readonly [typeof objectStore, typeof packageRegistry]>;
    type RegistryApi = ProviderComponentApi<typeof packageRegistry>;
    type GetObjectReturn = Infer<typeof objectStore.resourceTypes.bucket.operations.getObject.returns>;

    type BucketHasSetup = "setup" extends keyof StoreApi["buckets"] ? true : false;
    type PackageHasSetup = "setup" extends keyof RegistryApi["packages"] ? true : false;
    const _bucketHasSetup: BucketHasSetup = false;
    const _packageHasSetup: PackageHasSetup = true;

    type PackageSetup = typeof packageRegistry.resourceTypes.package.setup extends Option.Option<infer Setup> ? Setup : never;
    type PackageSetupArgs = SetupArgs<PackageSetup>;
    const _sampleSetupArgs: PackageSetupArgs = {
      repository: {
        provider: "git-host",
        resourceType: "repository",
        id: "jive-sh/jive",
        system: "github",
        parts: { organization: "jive-sh", name: "jive" },
      },
      environment: "latest",
      workflowFile: "pipeline.yml",
    };

    const generatedSetupArgs = v.object({
      connection: v.string(),
      caller: v.object({ holder: v.string(), organization: v.string() }),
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
    const _assertSetupMatchesCodegen = (ref: GeneratedSetupRef): RegistryApi["packages"]["setup"] => ref;
    const _assertMultiSetup = (ref: MultiApi["packages"]["setup"]): RegistryApi["packages"]["setup"] => ref;

    const _assertModules: keyof StoreApi = "buckets";
    const _assertConnection: keyof MultiApi = "connection";
    const _assertReturn: GetObjectReturn = { status: "ready", url: "https://example.com" };
    const _assertGenericRef: ResourceRef = _sampleSetupArgs.repository;

    expect(_bucketHasSetup).toBe(false);
    expect(_packageHasSetup).toBe(true);
    expect(_assertModules).toBe("buckets");
    expect(_assertConnection).toBe("connection");
    expect(_assertReturn.status).toBe("ready");
    expect(_assertGenericRef.provider).toBe("git-host");
    expect(generatedSetupArgs.kind).toBe("object");
    expect(typeof _assertSetupMatchesCodegen).toBe("function");
    expect(typeof _assertMultiSetup).toBe("function");
  });

  test("resourceRef, resourceRefOf, and setupArgValidators build canonical Convex validators", () => {
    expect(serializeValidator(resourceRef, "resourceRef")).toEqual(
      Result.succeed({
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
        },
      }),
    );

    expect(serializeValidator(resourceRefOf("git-host", "repository"), "repoRef")).toEqual(
      Result.succeed({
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
        },
      }),
    );

    const setup = Option.getOrThrow(packageRegistry.resourceTypes.package.setup);
    const serialized = Result.getOrThrow(serializePropertyValidators(setupArgValidators(setup), "setup.args"));
    expect(Object.keys(serialized).sort()).toEqual(["access", "environment", "mirror", "repository", "workflowFile"]);
    expect(serialized).toMatchObject({
      repository: { optional: false },
      mirror: { optional: true },
      environment: { optional: false },
      workflowFile: { optional: true },
    });
  });
});
