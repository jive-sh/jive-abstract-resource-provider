import { describe, expect, test } from "bun:test";
import type { FunctionReference } from "convex/server";
import { v, type Infer } from "convex/values";
import { Option, Predicate, Record, Result } from "effect";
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
  type ResourceRefOf,
  type SetupArgs,
} from "./provider";
import { serializeObjectField, serializePropertyValidators, serializeValidator, type SerializedValidator } from "./serializer";
import { ensuredOf, grant, resourceRef, resourceRefOf, unavailable } from "./validators";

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
    expect(typeof _assertSetupMatchesCodegen).toBe("function");
    expect(typeof _assertMultiSetup).toBe("function");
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
});
