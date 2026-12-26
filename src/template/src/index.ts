import { v } from "convex/values";
import { defineResourceProvider, defineResourceType, segmentedId, type ComponentName, type ProviderComponentApi } from "jive-abstract-resource-provider";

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
        readId: itemId.fromParts,
        write: (_spec, { parts }) => ({ account: parts.account, name: parts.name }),
      },
      listedIn: "everything",
      idAfterChanges: () => "unchanged",
      permissions: ["read", "write"],
      requires: {
        create: "write",
        get: "read",
        list: "read",
        update: "write",
        remove: "write",
      },
      // Optionally declare `setup` (spreading `SETUP_DEFAULTS`) for idempotent cross-resource organization-deploy wiring.
      operations: {},
    }),
  },
});

/** The functions an `example-provider` connector exposes, as its build checks them. */
export type ResourceProviderComponentApi<Name extends ComponentName = ComponentName> = ProviderComponentApi<typeof resourceProvider, Name>;
