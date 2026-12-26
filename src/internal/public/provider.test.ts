import { describe, expect, test } from "bun:test";
import { v, type Infer } from "convex/values";
import { segmentedId } from "./ids";
import {
  defineProvider,
  defineResourceProvider,
  defineResourceType,
  resourceTypeNamed,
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
        read: bucketId.ofParts,
        write: (_spec, { parts }) => ({ account: parts["account"]!, name: parts["name"]! }),
      },
      listedIn: { id: null, read: () => "everything", write: (parent) => parent },
      idAfter: () => "unchanged",
      permissions: ["read", "write"],
      requires: { create: "write", get: "read", list: "read", update: "write", remove: "write" },
      operations: {
        getObject: {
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

  test("resourceTypeNamed resolves declared types and returns null for unknown names", () => {
    const bucket = resourceTypeNamed(objectStore, "bucket");
    expect(bucket).not.toBeNull();
    expect(bucket!.module).toBe("buckets");
    expect(resourceTypeNamed(objectStore, "missing")).toBeNull();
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
