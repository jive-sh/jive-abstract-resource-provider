import { v } from "convex/values";
import {
  defineResourceProvider,
  defineResourceType,
  segmentedId,
  type ProviderComponentApi,
} from "jive-abstract-resource-provider";

/** A sample resource ID scoped to an account. Replace with the real system's ID segments. */
export const itemId = segmentedId({
  parts: [
    { name: "account", allowed: /^[a-z0-9][a-z0-9_-]{0,63}$/ },
    { name: "name", allowed: /^[a-z0-9][a-z0-9._-]{0,63}$/ },
  ],
  ignoresCase: false,
  reach: "account",
});

const itemSpec = v.object({
  account: v.string(),
  name: v.string(),
});

/** Resource provider definition for `example-provider`. */
export const resourceProvider = defineResourceProvider({
  kind: "example-provider",
  resourceTypes: {
    item: defineResourceType({
      module: "items",
      label: "Items",
      description: "Items managed by example-provider connectors",
      spec: itemSpec,
      resource: v.object({ id: v.string(), ...itemSpec.fields }),
      changes: v.object({}),
      parent: v.object({}),
      id: itemId,
      createdIn: {
        id: itemId,
        read: itemId.ofParts,
        write: (_spec, { parts }) => ({ account: parts["account"]!, name: parts["name"]! }),
      },
      listedIn: {
        id: null,
        read: () => "everything",
        write: (parent) => parent,
      },
      idAfter: () => "unchanged",
      permissions: ["read", "write"],
      requires: {
        create: "write",
        get: "read",
        list: "read",
        update: "write",
        remove: "write",
      },
      operations: {},
    }),
  },
});

export type ResourceProviderComponentApi<Name extends string | undefined = string | undefined> =
  ProviderComponentApi<typeof resourceProvider, Name>;
