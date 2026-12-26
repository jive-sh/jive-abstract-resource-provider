import { describe, expect, test } from "bun:test";
import { v } from "convex/values";
import { Result, Schema } from "effect";
import { resourceProvider as sampleProvider } from "../../template/src/index";
import samplePackageJson from "../../template/package.json";
import { segmentedId, type IdFormat } from "./ids";
import { defineResourceProvider, defineResourceType, type ResourceProviderDefinition } from "./provider";
import {
  expectedKindForPackageName,
  extractResourceProviderManifest,
  ResourceProviderManifestSchema,
  validateResourceProvider,
} from "./resource-provider-manifest";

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

const makeValidObservabilityProvider = (): ResourceProviderDefinition =>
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
        createdIn: { id: projectId, read: projectId.ofParts, write: (_s, { parts }) => ({ project: parts["project"]! }) },
        listedIn: { id: null, read: () => "everything", write: (p) => p },
        idAfter: () => "unchanged",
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
        createdIn: { id: projectId, read: ({ project }) => projectId.ofParts({ project }), write: (spec, { parts }) => ({ ...spec, project: parts["project"]! }) },
        listedIn: { id: projectId, read: ({ project }) => projectId.ofParts({ project }), write: (_p, { parts }) => ({ project: parts["project"]! }) },
        idAfter: () => "unchanged",
        permissions: ["read", "write", "acknowledge"],
        requires: { create: "write", get: "read", list: "read", update: "write", remove: "write" },
        operations: {
          previewCreate: {
            authorizeAt: "createdIn",
            requires: "write",
            args: { spec: v.object({ name: v.string() }), sourceProject: v.optional(v.string()) },
            idArguments: [{ argument: "sourceProject", resourceType: "project", permission: "read" }],
            returns: v.object({ ok: v.boolean() }),
          },
          mute: {
            requires: "acknowledge",
            args: { minutes: v.number() },
            returns: v.object({ mutedUntil: v.number() }),
          },
        },
      }),
    },
  });

describe("expectedKindForPackageName", () => {
  test.each([
    { label: "ecosystem package", packageName: "jive-resource-provider-observability", configuredKind: undefined, ok: true, kind: "observability" },
    { label: "ecosystem multi-word kind", packageName: "jive-resource-provider-object-store", configuredKind: undefined, ok: true, kind: "object-store" },
    { label: "org-scoped conventional name", packageName: "@acme/resource-provider-billing", configuredKind: undefined, ok: true, kind: "billing" },
    { label: "org-scoped with explicit kind", packageName: "@acme/billing-provider", configuredKind: "billing", ok: true, kind: "billing" },
    { label: "old abstract prefix rejected", packageName: "jive-abstract-resource-provider-object-store", configuredKind: undefined, ok: false, kind: undefined },
    { label: "arbitrary unscoped name rejected", packageName: "my-provider", configuredKind: undefined, ok: false, kind: undefined },
    { label: "ecosystem conflicting configuredKind rejected", packageName: "jive-resource-provider-observability", configuredKind: "billing", ok: false, kind: undefined },
    { label: "scoped without convention or configuredKind rejected", packageName: "@acme/billing-provider", configuredKind: undefined, ok: false, kind: undefined },
  ])("$label", ({ packageName, configuredKind, ok, kind }) => {
    const result = expectedKindForPackageName({ packageName, configuredKind });
    expect(Result.isSuccess(result)).toBe(ok);
    if (ok && Result.isSuccess(result)) {
      expect(result.success).toBe(kind!);
    }
  });
});

describe("extractResourceProviderManifest & validateResourceProvider", () => {
  test("extracts and validates a multi-resource provider with operations and idArguments", () => {
    const result = extractResourceProviderManifest({
      packageName: "jive-resource-provider-observability",
      entry: { observability: makeValidObservabilityProvider(), helper: () => 42 },
    });
    expect(Result.isSuccess(result)).toBe(true);
    if (Result.isFailure(result)) return;

    const manifest = result.success;
    expect(manifest.kind).toBe("observability");
    expect(manifest.exportName).toBe("observability");
    expect(manifest.resourceTypes.map((rt) => rt.module)).toEqual(["projects", "monitors"]);
    expect(manifest.resourceTypes[1]!.idParts).toEqual(["project", "monitor"]);
    expect(manifest.resourceTypes[1]!.operations.map((op) => op.name)).toEqual(["previewCreate", "mute"]);
    expect(manifest.resourceTypes[1]!.operations[0]!.authorizeAt).toBe("createdIn");
    expect(manifest.resourceTypes[1]!.operations[0]!.idArguments).toEqual([
      { argument: "sourceProject", resourceType: "project", permission: "read" },
    ]);
    expect(() => Schema.decodeUnknownSync(ResourceProviderManifestSchema)(manifest)).not.toThrow();
  });

  test("validates the sample package in src/template/", () => {
    const result = extractResourceProviderManifest({
      packageName: samplePackageJson.name,
      entry: { resourceProvider: sampleProvider },
    });
    expect(Result.isSuccess(result)).toBe(true);
    if (Result.isSuccess(result)) {
      expect(result.success.kind).toBe("example-provider");
      expect(result.success.exportName).toBe("resourceProvider");
    }
  });

  test("fails when zero or multiple providers are exported", () => {
    const none = extractResourceProviderManifest({
      packageName: "jive-resource-provider-observability",
      entry: { helper: 123 },
    });
    expect(Result.isFailure(none)).toBe(true);

    const two = extractResourceProviderManifest({
      packageName: "jive-resource-provider-observability",
      entry: { a: makeValidObservabilityProvider(), b: makeValidObservabilityProvider() },
    });
    expect(Result.isFailure(two)).toBe(true);
  });

  test("fails when provider.kind disagrees with package name", () => {
    const result = validateResourceProvider({
      provider: makeValidObservabilityProvider(),
      exportName: "observability",
      packageName: "jive-resource-provider-billing",
    });
    expect(Result.isFailure(result)).toBe(true);
    if (Result.isFailure(result)) {
      expect(result.failure.join("\n")).toContain('requires kind "billing"');
    }
  });

  test("fails on duplicate or invalid module names", () => {
    const base = makeValidObservabilityProvider();
    const duplicateModule: ResourceProviderDefinition = {
      ...base,
      resourceTypes: {
        ...base.resourceTypes,
        monitor: { ...base.resourceTypes["monitor"]!, module: "projects" },
      },
    };
    const dupResult = validateResourceProvider({
      provider: duplicateModule,
      exportName: "observability",
      packageName: "jive-resource-provider-observability",
    });
    expect(Result.isFailure(dupResult)).toBe(true);
    if (Result.isFailure(dupResult)) {
      expect(dupResult.failure.join("\n")).toContain("collides");
    }

    const badIdentifier: ResourceProviderDefinition = {
      ...base,
      resourceTypes: {
        project: { ...base.resourceTypes["project"]!, module: "not-an-identifier" },
      },
    };
    expect(
      Result.isFailure(
        validateResourceProvider({
          provider: badIdentifier,
          exportName: "observability",
          packageName: "jive-resource-provider-observability",
        }),
      ),
    ).toBe(true);

    const reservedModule: ResourceProviderDefinition = {
      ...base,
      resourceTypes: {
        project: { ...base.resourceTypes["project"]!, module: "connection" },
      },
    };
    expect(
      Result.isFailure(
        validateResourceProvider({
          provider: reservedModule,
          exportName: "observability",
          packageName: "jive-resource-provider-observability",
        }),
      ),
    ).toBe(true);
  });

  test.each([
    { action: "create" },
    { action: "get" },
    { action: "list" },
    { action: "update" },
    { action: "remove" },
  ])("fails when an operation collides with CRUD action $action", ({ action }) => {
    const base = makeValidObservabilityProvider();
    const colliding: ResourceProviderDefinition = {
      ...base,
      resourceTypes: {
        project: {
          ...base.resourceTypes["project"]!,
          operations: {
            [action]: { args: {}, returns: v.null(), requires: "read" },
          },
        },
      },
    };
    const result = validateResourceProvider({
      provider: colliding,
      exportName: "observability",
      packageName: "jive-resource-provider-observability",
    });
    expect(Result.isFailure(result)).toBe(true);
    if (Result.isFailure(result)) {
      expect(result.failure.join("\n")).toContain(`collides with standard CRUD action "${action}"`);
    }
  });

  test("fails when CRUD, operation, or idArguments permission is missing from permissions", () => {
    const base = makeValidObservabilityProvider();

    const missingCrudPerm: ResourceProviderDefinition = {
      ...base,
      resourceTypes: {
        project: {
          ...base.resourceTypes["project"]!,
          requires: { create: "admin", get: "read", list: "read", update: "read", remove: "read" },
        },
      },
    };
    expect(
      Result.isFailure(
        validateResourceProvider({
          provider: missingCrudPerm,
          exportName: "observability",
          packageName: "jive-resource-provider-observability",
        }),
      ),
    ).toBe(true);

    const missingOpPerm: ResourceProviderDefinition = {
      ...base,
      resourceTypes: {
        project: {
          ...base.resourceTypes["project"]!,
          operations: {
            ping: { args: {}, returns: v.boolean(), requires: "unknown-perm" },
          },
        },
      },
    };
    expect(
      Result.isFailure(
        validateResourceProvider({
          provider: missingOpPerm,
          exportName: "observability",
          packageName: "jive-resource-provider-observability",
        }),
      ),
    ).toBe(true);

    const missingIdArgPerm: ResourceProviderDefinition = {
      ...base,
      resourceTypes: {
        ...base.resourceTypes,
        monitor: {
          ...base.resourceTypes["monitor"]!,
          operations: {
            link: {
              requires: "write",
              args: { targetProject: v.string() },
              idArguments: [{ argument: "targetProject", resourceType: "project", permission: "delete" }],
              returns: v.null(),
            },
          },
        },
      },
    };
    expect(
      Result.isFailure(
        validateResourceProvider({
          provider: missingIdArgPerm,
          exportName: "observability",
          packageName: "jive-resource-provider-observability",
        }),
      ),
    ).toBe(true);
  });

  test("fails when an IdFormat accepts unsafe characters", () => {
    const unsafeFormat: IdFormat<"name"> = {
      parse: (text) => ({ id: text, reach: text, parts: { name: text } }),
      ofParts: ({ name }) => ({ id: name, reach: name, parts: { name } }),
    };
    const base = makeValidObservabilityProvider();
    const unsafeProvider: ResourceProviderDefinition = {
      ...base,
      resourceTypes: {
        project: {
          ...base.resourceTypes["project"]!,
          id: unsafeFormat,
        },
      },
    };
    const result = validateResourceProvider({
      provider: unsafeProvider,
      exportName: "observability",
      packageName: "jive-resource-provider-observability",
    });
    expect(Result.isFailure(result)).toBe(true);
    if (Result.isFailure(result)) {
      expect(result.failure.join("\n")).toContain("accepted an unsafe id");
    }
  });
});
