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
  isValidResourceTypeName,
  ResourceProviderManifestSchema,
  ResourceTypeNameSchema,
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

  test("accepts JS reserved words like 'package' as resourceTypes keys while keeping module/export/operation restrictions", () => {
    const orgId = segmentedId({
      parts: [{ name: "organization", allowed: /^[a-z0-9-]+$/ }],
      ignoresCase: false,
      reach: "organization",
    });
    const packageId = segmentedId({
      parts: [
        { name: "organization", allowed: /^[a-z0-9-]+$/ },
        { name: "name", allowed: /^[a-z0-9._-]+$/ },
      ],
      ignoresCase: false,
      reach: "organization",
    });

    const packageRegistry = defineResourceProvider({
      kind: "package-registry",
      resourceTypes: {
        organization: defineResourceType({
          module: "organizations",
          label: "Organizations",
          description: "Registry organizations",
          spec: v.object({ organization: v.string() }),
          resource: v.object({ id: v.string(), organization: v.string() }),
          changes: v.object({}),
          parent: v.object({}),
          id: orgId,
          createdIn: { id: orgId, read: orgId.ofParts, write: (_s, { parts }) => ({ organization: parts["organization"]! }) },
          listedIn: { id: null, read: () => "everything", write: (p) => p },
          idAfter: () => "unchanged",
          permissions: ["read"],
          requires: { create: "read", get: "read", list: "read", update: "read", remove: "read" },
          operations: {},
        }),
        package: defineResourceType({
          module: "packages",
          label: "Packages",
          description: "Published packages",
          spec: v.object({ organization: v.string(), name: v.string() }),
          resource: v.object({ id: v.string(), organization: v.string(), name: v.string() }),
          changes: v.object({}),
          parent: v.object({ organization: v.string() }),
          id: packageId,
          createdIn: { id: orgId, read: ({ organization }) => orgId.ofParts({ organization }), write: (spec, { parts }) => ({ ...spec, organization: parts["organization"]! }) },
          listedIn: { id: orgId, read: ({ organization }) => orgId.ofParts({ organization }), write: (_p, { parts }) => ({ organization: parts["organization"]! }) },
          idAfter: () => "unchanged",
          permissions: ["read", "publish"],
          requires: { create: "publish", get: "read", list: "read", update: "publish", remove: "publish" },
          operations: {
            deprecate: {
              requires: "publish",
              args: { replacementPackage: v.optional(v.string()) },
              idArguments: [{ argument: "replacementPackage", resourceType: "package", permission: "read" }],
              returns: v.object({ ok: v.boolean() }),
            },
          },
        }),
      },
    });

    const validated = validateResourceProvider({
      provider: packageRegistry,
      exportName: "packageRegistry",
      packageName: "jive-resource-provider-package-registry",
    });
    expect(Result.isSuccess(validated)).toBe(true);
    if (Result.isFailure(validated)) return;

    const extracted = extractResourceProviderManifest({
      packageName: "jive-resource-provider-package-registry",
      entry: { packageRegistry },
    });
    expect(Result.isSuccess(extracted)).toBe(true);
    if (Result.isFailure(extracted)) return;

    expect(extracted.success.resourceTypes.map((rt) => ({ name: rt.name, module: rt.module }))).toEqual([
      { name: "organization", module: "organizations" },
      { name: "package", module: "packages" },
    ]);
    expect(() => Schema.decodeUnknownSync(ResourceProviderManifestSchema)(extracted.success)).not.toThrow();
  });

  test.each([
    { name: "package", valid: true },
    { name: "class", valid: true },
    { name: "default", valid: true },
    { name: "import", valid: true },
    { name: "monitor_1", valid: true },
    { name: "$item", valid: true },
    { name: "my-package", valid: false },
    { name: "my package", valid: false },
    { name: "1package", valid: false },
    { name: "", valid: false },
    { name: "__proto__", valid: false },
    { name: "constructor", valid: false },
    { name: "prototype", valid: false },
  ])("ResourceTypeNameSchema & isValidResourceTypeName handle $name -> $valid", ({ name, valid }) => {
    expect(isValidResourceTypeName(name)).toBe(valid);
    const decoded = Schema.decodeUnknownResult(ResourceTypeNameSchema)(name);
    expect(Result.isSuccess(decoded)).toBe(valid);

    const base = makeValidObservabilityProvider();
    const resourceTypes: Record<string, (typeof base.resourceTypes)[string]> = {};
    Object.defineProperty(resourceTypes, name, {
      value: base.resourceTypes["project"]!,
      enumerable: true,
      configurable: true,
      writable: true,
    });
    const result = validateResourceProvider({
      provider: { ...base, resourceTypes },
      exportName: "observability",
      packageName: "jive-resource-provider-observability",
    });
    expect(Result.isSuccess(result)).toBe(valid);
  });

  test("still rejects reserved JS keywords for exportName, module, and operationName", () => {
    const base = makeValidObservabilityProvider();

    const reservedExport = validateResourceProvider({
      provider: base,
      exportName: "package",
      packageName: "jive-resource-provider-observability",
    });
    expect(Result.isFailure(reservedExport)).toBe(true);
    if (Result.isFailure(reservedExport)) {
      expect(reservedExport.failure.join("\n")).toContain("non-reserved JavaScript identifier");
    }

    const reservedModule = validateResourceProvider({
      provider: {
        ...base,
        resourceTypes: {
          project: { ...base.resourceTypes["project"]!, module: "package" },
        },
      },
      exportName: "observability",
      packageName: "jive-resource-provider-observability",
    });
    expect(Result.isFailure(reservedModule)).toBe(true);
    if (Result.isFailure(reservedModule)) {
      expect(reservedModule.failure.join("\n")).toContain("non-reserved JavaScript identifier");
    }

    const reservedOperation = validateResourceProvider({
      provider: {
        ...base,
        resourceTypes: {
          project: {
            ...base.resourceTypes["project"]!,
            operations: {
              class: { args: {}, returns: v.null(), requires: "read" },
            },
          },
        },
      },
      exportName: "observability",
      packageName: "jive-resource-provider-observability",
    });
    expect(Result.isFailure(reservedOperation)).toBe(true);
    if (Result.isFailure(reservedOperation)) {
      expect(reservedOperation.failure.join("\n")).toContain("non-reserved JavaScript identifier");
    }

    const validManifest = validateResourceProvider({
      provider: base,
      exportName: "observability",
      packageName: "jive-resource-provider-observability",
    });
    expect(Result.isSuccess(validManifest)).toBe(true);
    if (Result.isFailure(validManifest)) return;

    expect(Result.isFailure(Schema.decodeUnknownResult(ResourceProviderManifestSchema)({
      ...validManifest.success,
      exportName: "package",
    }))).toBe(true);

    expect(Result.isFailure(Schema.decodeUnknownResult(ResourceProviderManifestSchema)({
      ...validManifest.success,
      resourceTypes: [
        { ...validManifest.success.resourceTypes[0]!, module: "package" },
      ],
    }))).toBe(true);

    expect(Result.isFailure(Schema.decodeUnknownResult(ResourceProviderManifestSchema)({
      ...validManifest.success,
      resourceTypes: [
        {
          ...validManifest.success.resourceTypes[0]!,
          operations: [{
            name: "class",
            requires: "read",
            idArguments: [],
            args: {},
            returns: { type: "null" },
          }],
        },
      ],
    }))).toBe(true);
  });
});

describe("extractResourceProviderManifest multi-export strict-superset resolution", () => {
  const serverId = segmentedId({
    parts: [{ name: "server", allowed: /^[a-z0-9-]+$/ }],
    ignoresCase: false,
    reach: "server",
  });

  const deploymentId = segmentedId({
    parts: [
      { name: "server", allowed: /^[a-z0-9-]+$/ },
      { name: "deployment", allowed: /^[a-z0-9-]+$/ },
    ],
    ignoresCase: false,
    reach: "server",
  });

  const volumeId = segmentedId({
    parts: [
      { name: "server", allowed: /^[a-z0-9-]+$/ },
      { name: "volume", allowed: /^[a-z0-9-]+$/ },
    ],
    ignoresCase: false,
    reach: "server",
  });

  const makeServerType = (overrides?: {
    readonly label?: string;
    readonly reversedSpecFieldOrder?: boolean;
  }) =>
    defineResourceType({
      module: "servers",
      label: overrides?.label ?? "Servers",
      description: "Backend host servers",
      spec: overrides?.reversedSpecFieldOrder
        ? v.object({ region: v.string(), server: v.string() })
        : v.object({ server: v.string(), region: v.string() }),
      resource: v.object({ id: v.string(), server: v.string(), region: v.string() }),
      changes: v.object({}),
      parent: v.object({}),
      id: serverId,
      createdIn: {
        id: serverId,
        read: ({ server }) => serverId.ofParts({ server }),
        write: (spec, { parts }) => ({ ...spec, server: parts["server"]! }),
      },
      listedIn: { id: null, read: () => "everything", write: (p) => p },
      idAfter: () => "unchanged",
      permissions: ["read", "write"],
      requires: { create: "write", get: "read", list: "read", update: "write", remove: "write" },
      operations: {},
    });

  const makeDeploymentType = () =>
    defineResourceType({
      module: "deployments",
      label: "Deployments",
      description: "Server deployments",
      spec: v.object({ server: v.string(), deployment: v.string() }),
      resource: v.object({ id: v.string(), server: v.string(), deployment: v.string() }),
      changes: v.object({}),
      parent: v.object({ server: v.string() }),
      id: deploymentId,
      createdIn: {
        id: serverId,
        read: ({ server }) => serverId.ofParts({ server }),
        write: (spec, { parts }) => ({ ...spec, server: parts["server"]! }),
      },
      listedIn: {
        id: serverId,
        read: ({ server }) => serverId.ofParts({ server }),
        write: (_p, { parts }) => ({ server: parts["server"]! }),
      },
      idAfter: () => "unchanged",
      permissions: ["read", "deploy"],
      requires: { create: "deploy", get: "read", list: "read", update: "deploy", remove: "deploy" },
      operations: {},
    });

  const makeVolumeType = () =>
    defineResourceType({
      module: "volumes",
      label: "Volumes",
      description: "Attached volumes",
      spec: v.object({ server: v.string(), volume: v.string() }),
      resource: v.object({ id: v.string(), server: v.string(), volume: v.string() }),
      changes: v.object({}),
      parent: v.object({ server: v.string() }),
      id: volumeId,
      createdIn: {
        id: serverId,
        read: ({ server }) => serverId.ofParts({ server }),
        write: (spec, { parts }) => ({ ...spec, server: parts["server"]! }),
      },
      listedIn: {
        id: serverId,
        read: ({ server }) => serverId.ofParts({ server }),
        write: (_p, { parts }) => ({ server: parts["server"]! }),
      },
      idAfter: () => "unchanged",
      permissions: ["read", "write"],
      requires: { create: "write", get: "read", list: "read", update: "write", remove: "write" },
      operations: {},
    });

  test("succeeds for a valid base + strict-superset variant and emits the superset manifest", () => {
    const server = makeServerType();
    const deployment = makeDeploymentType();

    const backendHost = defineResourceProvider({
      kind: "backend-host",
      resourceTypes: { server },
    });
    const backendHostWithDeployments = defineResourceProvider({
      kind: "backend-host",
      resourceTypes: { server, deployment },
    });

    const result = extractResourceProviderManifest({
      packageName: "jive-resource-provider-backend-host",
      entry: { backendHost, backendHostWithDeployments },
    });
    expect(Result.isSuccess(result)).toBe(true);
    if (Result.isFailure(result)) return;

    expect(result.success.kind).toBe("backend-host");
    expect(result.success.exportName).toBe("backendHostWithDeployments");
    expect(result.success.resourceTypes.map((rt) => ({ name: rt.name, module: rt.module }))).toEqual([
      { name: "server", module: "servers" },
      { name: "deployment", module: "deployments" },
    ]);
    expect(() => Schema.decodeUnknownSync(ResourceProviderManifestSchema)(result.success)).not.toThrow();
  });

  test("treats deep-JSON-equal overlapping resource types as matching even with different object key order", () => {
    const backendHost = defineResourceProvider({
      kind: "backend-host",
      resourceTypes: { server: makeServerType({ reversedSpecFieldOrder: false }) },
    });
    const backendHostWithDeployments = defineResourceProvider({
      kind: "backend-host",
      resourceTypes: {
        server: makeServerType({ reversedSpecFieldOrder: true }),
        deployment: makeDeploymentType(),
      },
    });

    const result = extractResourceProviderManifest({
      packageName: "jive-resource-provider-backend-host",
      entry: { backendHost, backendHostWithDeployments },
    });
    expect(Result.isSuccess(result)).toBe(true);
    if (Result.isSuccess(result)) {
      expect(result.success.exportName).toBe("backendHostWithDeployments");
    }
  });

  test("fails when overlapping resource type definitions conflict", () => {
    const backendHost = defineResourceProvider({
      kind: "backend-host",
      resourceTypes: { server: makeServerType({ label: "Servers" }) },
    });
    const backendHostWithDeployments = defineResourceProvider({
      kind: "backend-host",
      resourceTypes: {
        server: makeServerType({ label: "Compute Servers" }),
        deployment: makeDeploymentType(),
      },
    });

    const result = extractResourceProviderManifest({
      packageName: "jive-resource-provider-backend-host",
      entry: { backendHost, backendHostWithDeployments },
    });
    expect(Result.isFailure(result)).toBe(true);
    if (Result.isFailure(result)) {
      const message = result.failure.join("\n");
      expect(message).toContain("resourceTypes.server");
      expect(message).toContain("backendHost");
      expect(message).toContain("backendHostWithDeployments");
      expect(message).toContain("conflicts");
    }
  });

  test("fails on disjoint or partially overlapping multi-exports with no strict superset", () => {
    const serverOnly = defineResourceProvider({
      kind: "backend-host",
      resourceTypes: { server: makeServerType() },
    });
    const deploymentOnly = defineResourceProvider({
      kind: "backend-host",
      resourceTypes: { deployment: makeDeploymentType() },
    });

    const disjoint = extractResourceProviderManifest({
      packageName: "jive-resource-provider-backend-host",
      entry: { serverOnly, deploymentOnly },
    });
    expect(Result.isFailure(disjoint)).toBe(true);
    if (Result.isFailure(disjoint)) {
      const message = disjoint.failure.join("\n");
      expect(message).toContain("no unique strict superset");
      expect(message).toContain("serverOnly");
      expect(message).toContain("deploymentOnly");
    }

    const withVolumes = defineResourceProvider({
      kind: "backend-host",
      resourceTypes: { server: makeServerType(), volume: makeVolumeType() },
    });
    const withDeployments = defineResourceProvider({
      kind: "backend-host",
      resourceTypes: { server: makeServerType(), deployment: makeDeploymentType() },
    });

    const partial = extractResourceProviderManifest({
      packageName: "jive-resource-provider-backend-host",
      entry: { withVolumes, withDeployments },
    });
    expect(Result.isFailure(partial)).toBe(true);
    if (Result.isFailure(partial)) {
      expect(partial.failure.join("\n")).toContain("no unique strict superset");
    }
  });

  test("fails on duplicate identical-key exports", () => {
    const server = makeServerType();
    const deployment = makeDeploymentType();

    const duplicateSingle = extractResourceProviderManifest({
      packageName: "jive-resource-provider-backend-host",
      entry: {
        backendHostA: defineResourceProvider({ kind: "backend-host", resourceTypes: { server } }),
        backendHostB: defineResourceProvider({ kind: "backend-host", resourceTypes: { server } }),
      },
    });
    expect(Result.isFailure(duplicateSingle)).toBe(true);
    if (Result.isFailure(duplicateSingle)) {
      const message = duplicateSingle.failure.join("\n");
      expect(message).toContain("identical largest resourceTypes keys");
      expect(message).toContain("backendHostA");
      expect(message).toContain("backendHostB");
    }

    const duplicateTop = extractResourceProviderManifest({
      packageName: "jive-resource-provider-backend-host",
      entry: {
        backendHost: defineResourceProvider({ kind: "backend-host", resourceTypes: { server } }),
        backendHostFullA: defineResourceProvider({ kind: "backend-host", resourceTypes: { server, deployment } }),
        backendHostFullB: defineResourceProvider({ kind: "backend-host", resourceTypes: { server, deployment } }),
      },
    });
    expect(Result.isFailure(duplicateTop)).toBe(true);
    if (Result.isFailure(duplicateTop)) {
      const message = duplicateTop.failure.join("\n");
      expect(message).toContain("identical largest resourceTypes keys");
      expect(message).toContain("backendHostFullA");
      expect(message).toContain("backendHostFullB");
    }
  });

  test("fails when exports have differing kind values or any export fails contract validation", () => {
    const server = makeServerType();
    const deployment = makeDeploymentType();

    const wrongSupersetKind = extractResourceProviderManifest({
      packageName: "jive-resource-provider-backend-host",
      entry: {
        backendHost: defineResourceProvider({ kind: "backend-host", resourceTypes: { server } }),
        otherHost: defineResourceProvider({ kind: "other-host", resourceTypes: { server, deployment } }),
      },
    });
    expect(Result.isFailure(wrongSupersetKind)).toBe(true);
    if (Result.isFailure(wrongSupersetKind)) {
      const message = wrongSupersetKind.failure.join("\n");
      expect(message).toContain('export "otherHost"');
      expect(message).toContain('requires kind "backend-host"');
    }

    const wrongSubsetKind = extractResourceProviderManifest({
      packageName: "jive-resource-provider-backend-host",
      entry: {
        otherHost: defineResourceProvider({ kind: "other-host", resourceTypes: { server } }),
        backendHostWithDeployments: defineResourceProvider({ kind: "backend-host", resourceTypes: { server, deployment } }),
      },
    });
    expect(Result.isFailure(wrongSubsetKind)).toBe(true);
    if (Result.isFailure(wrongSubsetKind)) {
      const message = wrongSubsetKind.failure.join("\n");
      expect(message).toContain('export "otherHost"');
      expect(message).toContain('requires kind "backend-host"');
    }

    const invalidSubsetContract = extractResourceProviderManifest({
      packageName: "jive-resource-provider-backend-host",
      entry: {
        brokenBase: defineResourceProvider({
          kind: "backend-host",
          resourceTypes: {
            server: {
              ...server,
              requires: { create: "nonexistent", get: "read", list: "read", update: "write", remove: "write" },
            },
          },
        }),
        backendHostWithDeployments: defineResourceProvider({ kind: "backend-host", resourceTypes: { server, deployment } }),
      },
    });
    expect(Result.isFailure(invalidSubsetContract)).toBe(true);
    if (Result.isFailure(invalidSubsetContract)) {
      const message = invalidSubsetContract.failure.join("\n");
      expect(message).toContain('export "brokenBase"');
      expect(message).toContain("nonexistent");
    }
  });
});
