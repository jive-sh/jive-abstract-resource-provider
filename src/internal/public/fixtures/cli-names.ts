import { v } from "convex/values";
import { Option } from "effect";
import { defineProvider, defineResourceProvider, defineResourceType, OPERATION_DEFAULTS, segmentedId } from "../../../index";

const id = segmentedId({ parts: [{ name: "name", allowed: /^[a-z0-9-]+$/ }], ignoresCase: false, reach: "name" });
const zoneId = segmentedId({ parts: [{ name: "zone", allowed: /^[a-z0-9-]+$/ }], ignoresCase: false, reach: "zone" });
export const common = {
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

export const recordSet = defineResourceType({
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
export const domainHost = defineResourceProvider({ kind: "domain-host", resourceTypes: { recordSet } });
export const pullRequest = defineResourceType({ ...common, module: "pullRequests", label: "Pull requests", description: "Changes proposed to a repository" });
export const sourceWriteAccess = {
  ...OPERATION_DEFAULTS,
  requires: "read",
  args: { repositoryImmutableId: v.string(), ownerImmutableId: v.string() },
  returns: v.object({ writable: v.boolean() }),
} as const;
export const repository = defineResourceType({
  ...common,
  module: "repositories",
  label: "Repositories",
  description: "Git repositories",
  operations: { sourceWriteAccess },
});
export const gitHost = defineProvider({ kind: "git-host", resourceTypes: { pullRequest, repository } });
