import { describe, expect, test } from "bun:test";
import { v, type Infer } from "convex/values";
import { Option } from "effect";
import { segmentedId, type ParsedId } from "./ids";
import {
  defineProvider,
  defineResourceProvider,
  defineResourceType,
  getResourceType,
  OPERATION_DEFAULTS,
  type ConnectorComponentApi,
  type ProviderComponentApi,
  type ProviderDefinition,
  type ResourceProviderDefinition,
} from "./provider";
import { unavailable } from "./validators";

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

  test("write gets the parts of the id by name, each one text", () => {
    const { createdIn } = objectStore.resourceTypes.bucket;
    const parsed: ParsedId<"account" | "name"> = { id: "acme/logs", reach: "acme", parts: { account: "acme", name: "logs" } };
    expect(createdIn.readId({ account: "acme", name: "logs" })).toEqual(Option.some(parsed));
    expect(createdIn.write({ account: "other", name: "other" }, parsed)).toEqual({ account: "acme", name: "logs" });
  });

  test("ProviderComponentApi and ConnectorComponentApi derive typed modules and operation return types", () => {
    type StoreApi = ProviderComponentApi<typeof objectStore>;
    type MultiApi = ConnectorComponentApi<readonly [typeof objectStore]>;
    type GetObjectReturn = Infer<typeof objectStore.resourceTypes.bucket.operations.getObject.returns>;

    // Compile-time structural assertions verified by tsc.
    const _assertModules: keyof StoreApi = "buckets";
    const _assertConnection: keyof MultiApi = "connection";
    const _assertReturn: GetObjectReturn = { status: "ready", url: "https://example.com" };
    expect(_assertModules).toBe("buckets");
    expect(_assertConnection).toBe("connection");
    expect(_assertReturn.status).toBe("ready");
  });
});
