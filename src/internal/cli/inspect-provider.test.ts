import { afterEach, describe, expect, test } from "bun:test";
import { BunFileSystem } from "@effect/platform-bun";
import { Effect, FileSystem, Formatter, Option, pipe } from "effect";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  BUILT_BASE_DIR,
  BUILT_ENTRY_PATH,
  BUILT_MANIFEST_PATH,
  inspectBuiltProvider,
  readPublishedResourceProviderManifest,
  verifyBuiltManifestMatches,
  writeResourceProviderManifest,
} from "./inspect-provider";

const SCRATCH_ROOT = resolve(import.meta.dir, "../../../.scratch/inspect-provider-test");

afterEach(() => {
  rmSync(SCRATCH_ROOT, { recursive: true, force: true });
});

const runFs = <A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem>) => Effect.runPromise(pipe(effect, Effect.provide(BunFileSystem.layer)));

const writeFixture = (name: string, entrySource: string, packageName = `jive-resource-provider-${name}`): string => {
  const dir = join(SCRATCH_ROOT, name);
  mkdirSync(join(dir, BUILT_BASE_DIR, "dist"), { recursive: true });
  writeFileSync(join(dir, BUILT_MANIFEST_PATH), `${Formatter.formatJson({ name: packageName, version: "0.1.0", files: ["dist", "src"] }, { space: 2 })}\n`);
  writeFileSync(join(dir, BUILT_ENTRY_PATH), entrySource);
  return dir;
};

describe("inspect-provider", () => {
  test("inspects a built provider, writes jive.resourceProvider, and verifies manifest equality", async () => {
    const publicIndexUrl = pathToFileURL(resolve(import.meta.dir, "../../index.ts")).href;
    const dir = writeFixture(
      "metrics",
      `import { v } from "convex/values";
import { OPERATION_DEFAULTS, defineResourceProvider, defineResourceType, segmentedId } from ${JSON.stringify(publicIndexUrl)};

const seriesId = segmentedId({
  parts: [{ name: "series", allowed: /^[a-z0-9-]+$/ }],
  ignoresCase: false,
  reach: "series",
});

export const metrics = defineResourceProvider({
  kind: "metrics",
  resourceTypes: {
    series: defineResourceType({
      module: "series",
      label: "Series",
      description: "Time-series metrics",
      spec: v.object({ series: v.string() }),
      resource: v.object({ id: v.string(), series: v.string() }),
      changes: v.object({}),
      parent: v.object({}),
      id: seriesId,
      createdIn: { id: seriesId, readId: seriesId.fromParts, write: (_s, { parts }) => ({ series: parts.series }) },
      listedIn: "everything",
      idAfterChanges: () => "unchanged",
      permissions: ["read", "write"],
      requires: { create: "write", get: "read", list: "read", update: "write", remove: "write" },
      operations: {
        query: { ...OPERATION_DEFAULTS, args: { from: v.number(), to: v.number() }, returns: v.array(v.number()), requires: "read" },
        ingestBatch: { ...OPERATION_DEFAULTS, args: { sampleCount: v.number() }, returns: v.null(), requires: "write" },
      },
    }),
  },
});
`,
    );

    const manifest = await runFs(inspectBuiltProvider({ rootDir: dir, packageName: "jive-resource-provider-metrics", maybeConfiguredKind: Option.none() }));
    expect(manifest.kind).toBe("metrics");
    expect(manifest.exportName).toBe("metrics");
    expect(manifest.resourceTypes.map(({ operations }) => operations.map(({ name }) => name))).toEqual([["query", "ingestBatch"]]);

    await runFs(writeResourceProviderManifest({ rootDir: dir, manifest }));
    const published = await runFs(readPublishedResourceProviderManifest(dir));
    expect(published).toEqual(manifest);
    expect(published.resourceTypes).toMatchObject([
      { name: "series", cli: { actions: { ingestBatch: { name: "ingest-batch", args: { id: "id", sampleCount: "sample-count" } } } } },
    ]);
    await runFs(verifyBuiltManifestMatches({ rootDir: dir, expected: manifest }));
  });

  test("fails when built provider violates contract or dist/base/package.json is stale", async () => {
    const dir = writeFixture("broken", `export const broken = { kind: "wrong-kind", resourceTypes: {} };\n`);
    await expect(
      runFs(inspectBuiltProvider({ rootDir: dir, packageName: "jive-resource-provider-broken", maybeConfiguredKind: Option.none() })),
    ).rejects.toThrow();
  });

  test("round-trips a built provider whose resourceTypes key is 'package' with module 'packages'", async () => {
    const publicIndexUrl = pathToFileURL(resolve(import.meta.dir, "../../index.ts")).href;
    const dir = writeFixture(
      "package-registry",
      `import { v } from "convex/values";
import { defineResourceProvider, defineResourceType, segmentedId } from ${JSON.stringify(publicIndexUrl)};

const packageId = segmentedId({
  parts: [
    { name: "organization", allowed: /^[a-z0-9-]+$/ },
    { name: "name", allowed: /^[a-z0-9._-]+$/ },
  ],
  ignoresCase: false,
  reach: "organization",
});

export const packageRegistry = defineResourceProvider({
  kind: "package-registry",
  resourceTypes: {
    package: defineResourceType({
      module: "packages",
      label: "Packages",
      description: "Published packages",
      spec: v.object({ organization: v.string(), name: v.string() }),
      resource: v.object({ id: v.string(), organization: v.string(), name: v.string() }),
      changes: v.object({}),
      parent: v.object({}),
      id: packageId,
      createdIn: { id: packageId, readId: packageId.fromParts, write: (_s, { parts }) => ({ organization: parts.organization, name: parts.name }) },
      listedIn: "everything",
      idAfterChanges: () => "unchanged",
      permissions: ["read", "publish"],
      requires: { create: "publish", get: "read", list: "read", update: "publish", remove: "publish" },
      operations: {},
    }),
  },
});
`,
    );

    const manifest = await runFs(
      inspectBuiltProvider({ rootDir: dir, packageName: "jive-resource-provider-package-registry", maybeConfiguredKind: Option.none() }),
    );
    expect(manifest.kind).toBe("package-registry");
    expect(manifest.resourceTypes.map((rt) => ({ name: rt.name, module: rt.module }))).toEqual([{ name: "package", module: "packages" }]);

    await runFs(writeResourceProviderManifest({ rootDir: dir, manifest }));
    const published = await runFs(readPublishedResourceProviderManifest(dir));
    expect(published).toEqual(manifest);
    await runFs(verifyBuiltManifestMatches({ rootDir: dir, expected: manifest }));
  });

  test("inspects a built provider exporting base + strict-superset variant and writes the superset manifest", async () => {
    const publicIndexUrl = pathToFileURL(resolve(import.meta.dir, "../../index.ts")).href;
    const dir = writeFixture(
      "backend-host",
      `import { v } from "convex/values";
import { defineResourceProvider, defineResourceType, segmentedId } from ${JSON.stringify(publicIndexUrl)};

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

const server = defineResourceType({
  module: "servers",
  label: "Servers",
  description: "Backend host servers",
  spec: v.object({ server: v.string() }),
  resource: v.object({ id: v.string(), server: v.string() }),
  changes: v.object({}),
  parent: v.object({}),
  id: serverId,
  createdIn: { id: serverId, readId: serverId.fromParts, write: (_s, { parts }) => ({ server: parts.server }) },
  listedIn: "everything",
  idAfterChanges: () => "unchanged",
  permissions: ["read", "write"],
  requires: { create: "write", get: "read", list: "read", update: "write", remove: "write" },
  operations: {},
});

const deployment = defineResourceType({
  module: "deployments",
  label: "Deployments",
  description: "Server deployments",
  spec: v.object({ server: v.string(), deployment: v.string() }),
  resource: v.object({ id: v.string(), server: v.string(), deployment: v.string() }),
  changes: v.object({}),
  parent: v.object({ server: v.string() }),
  id: deploymentId,
  createdIn: { id: serverId, readId: ({ server }) => serverId.fromParts({ server }), write: (spec, { parts }) => ({ ...spec, server: parts.server }) },
  listedIn: { id: serverId, readId: ({ server }) => serverId.fromParts({ server }), write: (_p, { parts }) => ({ server: parts.server }) },
  idAfterChanges: () => "unchanged",
  permissions: ["read", "deploy"],
  requires: { create: "deploy", get: "read", list: "read", update: "deploy", remove: "deploy" },
  operations: {},
});

export const backendHost = defineResourceProvider({
  kind: "backend-host",
  resourceTypes: { server },
});

export const backendHostWithDeployments = defineResourceProvider({
  kind: "backend-host",
  resourceTypes: { server, deployment },
});
`,
    );

    const manifest = await runFs(
      inspectBuiltProvider({ rootDir: dir, packageName: "jive-resource-provider-backend-host", maybeConfiguredKind: Option.none() }),
    );
    expect(manifest.kind).toBe("backend-host");
    expect(manifest.exportName).toBe("backendHostWithDeployments");
    expect(manifest.resourceTypes.map((rt) => ({ name: rt.name, module: rt.module }))).toEqual([
      { name: "server", module: "servers" },
      { name: "deployment", module: "deployments" },
    ]);

    await runFs(writeResourceProviderManifest({ rootDir: dir, manifest }));
    const published = await runFs(readPublishedResourceProviderManifest(dir));
    expect(published).toEqual(manifest);
    await runFs(verifyBuiltManifestMatches({ rootDir: dir, expected: manifest }));
  });

  test("fails when a built multi-export provider has conflicting overlapping resource type definitions", async () => {
    const publicIndexUrl = pathToFileURL(resolve(import.meta.dir, "../../index.ts")).href;
    const dir = writeFixture(
      "backend-host-conflict",
      `import { v } from "convex/values";
import { defineResourceProvider, defineResourceType, segmentedId } from ${JSON.stringify(publicIndexUrl)};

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

const makeServer = (label) => defineResourceType({
  module: "servers",
  label,
  description: "Backend host servers",
  spec: v.object({ server: v.string() }),
  resource: v.object({ id: v.string(), server: v.string() }),
  changes: v.object({}),
  parent: v.object({}),
  id: serverId,
  createdIn: { id: serverId, readId: serverId.fromParts, write: (_s, { parts }) => ({ server: parts.server }) },
  listedIn: "everything",
  idAfterChanges: () => "unchanged",
  permissions: ["read", "write"],
  requires: { create: "write", get: "read", list: "read", update: "write", remove: "write" },
  operations: {},
});

const deployment = defineResourceType({
  module: "deployments",
  label: "Deployments",
  description: "Server deployments",
  spec: v.object({ server: v.string(), deployment: v.string() }),
  resource: v.object({ id: v.string(), server: v.string(), deployment: v.string() }),
  changes: v.object({}),
  parent: v.object({ server: v.string() }),
  id: deploymentId,
  createdIn: { id: serverId, readId: ({ server }) => serverId.fromParts({ server }), write: (spec, { parts }) => ({ ...spec, server: parts.server }) },
  listedIn: { id: serverId, readId: ({ server }) => serverId.fromParts({ server }), write: (_p, { parts }) => ({ server: parts.server }) },
  idAfterChanges: () => "unchanged",
  permissions: ["read", "deploy"],
  requires: { create: "deploy", get: "read", list: "read", update: "deploy", remove: "deploy" },
  operations: {},
});

export const backendHost = defineResourceProvider({
  kind: "backend-host-conflict",
  resourceTypes: { server: makeServer("Servers") },
});

export const backendHostWithDeployments = defineResourceProvider({
  kind: "backend-host-conflict",
  resourceTypes: { server: makeServer("Different Servers"), deployment },
});
`,
    );

    await expect(
      runFs(inspectBuiltProvider({ rootDir: dir, packageName: "jive-resource-provider-backend-host-conflict", maybeConfiguredKind: Option.none() })),
    ).rejects.toThrow("conflicts with superset export");
  });

  test("round-trips a built provider declaring cross-resource setup on package-registry.package", async () => {
    const publicIndexUrl = pathToFileURL(resolve(import.meta.dir, "../../index.ts")).href;
    const dir = writeFixture(
      "package-registry-setup",
      `import { v } from "convex/values";
import { defineResourceProvider, defineResourceType, ensuredOf, segmentedId, SETUP_DEFAULTS } from ${JSON.stringify(publicIndexUrl)};

const packageId = segmentedId({
  parts: [
    { name: "organization", allowed: /^[a-z0-9-]+$/ },
    { name: "name", allowed: /^[a-z0-9._-]+$/ },
  ],
  ignoresCase: false,
  reach: "organization",
});

const packageResource = v.object({ id: v.string(), organization: v.string(), name: v.string() });

export const packageRegistry = defineResourceProvider({
  kind: "package-registry",
  resourceTypes: {
    package: defineResourceType({
      module: "packages",
      label: "Packages",
      description: "Published packages",
      spec: v.object({ organization: v.string(), name: v.string() }),
      resource: packageResource,
      changes: v.object({}),
      parent: v.object({}),
      id: packageId,
      createdIn: { id: packageId, readId: packageId.fromParts, write: (_s, { parts }) => ({ organization: parts.organization, name: parts.name }) },
      listedIn: "everything",
      idAfterChanges: () => "unchanged",
      permissions: ["read", "publish"],
      requires: { create: "publish", get: "read", list: "read", update: "publish", remove: "publish" },
      setup: {
        ...SETUP_DEFAULTS,
        requires: "publish",
        resourceArguments: [{ argument: "repository", provider: "git-host", resourceType: "repository", optional: false }],
        args: {
          workflowFile: v.optional(v.string()),
          environment: v.optional(v.string()),
        },
        returns: ensuredOf(packageResource),
      },
      operations: {},
    }),
  },
});
`,
      "jive-resource-provider-package-registry",
    );

    const manifest = await runFs(
      inspectBuiltProvider({ rootDir: dir, packageName: "jive-resource-provider-package-registry", maybeConfiguredKind: Option.none() }),
    );
    expect(manifest.kind).toBe("package-registry");
    const pkgType = Option.getOrThrow(Option.fromUndefinedOr(manifest.resourceTypes[0]));
    const setup = Option.getOrThrow(pkgType.setup);
    expect(setup.requires).toBe("publish");
    expect(setup.authorizeAt).toEqual(Option.none());
    expect(setup.resourceArguments).toEqual([{ argument: "repository", provider: "git-host", resourceType: "repository", optional: false }]);
    expect(setup.args).toEqual({
      workflowFile: { fieldType: { type: "string" }, optional: true },
      environment: { fieldType: { type: "string" }, optional: true },
    });

    await runFs(writeResourceProviderManifest({ rootDir: dir, manifest }));
    const published = await runFs(readPublishedResourceProviderManifest(dir));
    expect(published).toEqual(manifest);
    await runFs(verifyBuiltManifestMatches({ rootDir: dir, expected: manifest }));
  });

  test("round-trips a built provider declaring typed resource events and preserves payload schemas in dist/base/package.json", async () => {
    const publicIndexUrl = pathToFileURL(resolve(import.meta.dir, "../../index.ts")).href;
    const dir = writeFixture(
      "git-host-events",
      `import { v } from "convex/values";
import { defineResourceProvider, defineResourceType, segmentedId } from ${JSON.stringify(publicIndexUrl)};

const repoId = segmentedId({
  parts: [
    { name: "owner", allowed: /^[a-z0-9-]+$/ },
    { name: "name", allowed: /^[a-z0-9._-]+$/ },
  ],
  ignoresCase: true,
  reach: "owner",
});

const repoSpec = v.object({ owner: v.string(), name: v.string() });
const repoResource = v.object({ id: v.string(), owner: v.string(), name: v.string() });

export const gitHost = defineResourceProvider({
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
          payload: v.object({ number: v.number(), title: v.string(), draft: v.optional(v.boolean()) }),
        },
        "pull_request.synchronize": {
          description: "New commits were pushed to a pull request",
          payload: v.object({ number: v.number(), headSha: v.string() }),
        },
      },
    }),
    organization: defineResourceType({
      module: "organizations",
      label: "Organizations",
      description: "Git organizations",
      spec: v.object({ owner: v.string() }),
      resource: v.object({ id: v.string(), owner: v.string() }),
      changes: v.object({}),
      parent: v.object({}),
      id: segmentedId({ parts: [{ name: "owner", allowed: /^[a-z0-9-]+$/ }], ignoresCase: true, reach: "owner" }),
      createdIn: {
        id: segmentedId({ parts: [{ name: "owner", allowed: /^[a-z0-9-]+$/ }], ignoresCase: true, reach: "owner" }),
        readId: ({ owner }) => Option.some({ id: owner.toLowerCase(), reach: owner.toLowerCase(), parts: { owner } }),
        write: (_s, { parts }) => ({ owner: parts.owner }),
      },
      listedIn: "everything",
      idAfterChanges: () => "unchanged",
      permissions: ["read"],
      requires: { create: "read", get: "read", list: "read", update: "read", remove: "read" },
      operations: {},
    }),
  },
});
`.replace('import { v } from "convex/values";', 'import { v } from "convex/values";\nimport { Option } from "effect";'),
      "jive-resource-provider-git-host",
    );

    const manifest = await runFs(inspectBuiltProvider({ rootDir: dir, packageName: "jive-resource-provider-git-host", maybeConfiguredKind: Option.none() }));
    expect(manifest.kind).toBe("git-host");
    const repoType = Option.getOrThrow(Option.fromUndefinedOr(manifest.resourceTypes[0]));
    const orgType = Option.getOrThrow(Option.fromUndefinedOr(manifest.resourceTypes[1]));
    expect(Option.getOrThrow(repoType.events)).toEqual([
      {
        name: "pull_request.opened",
        description: "A pull request was opened",
        payload: {
          type: "object",
          value: {
            number: { fieldType: { type: "number" }, optional: false },
            title: { fieldType: { type: "string" }, optional: false },
            draft: { fieldType: { type: "boolean" }, optional: true },
          },
        },
      },
      {
        name: "pull_request.synchronize",
        description: "New commits were pushed to a pull request",
        payload: {
          type: "object",
          value: {
            number: { fieldType: { type: "number" }, optional: false },
            headSha: { fieldType: { type: "string" }, optional: false },
          },
        },
      },
    ]);
    expect(orgType.events).toEqual(Option.none());

    await runFs(writeResourceProviderManifest({ rootDir: dir, manifest }));
    const rawBuiltManifest = await Bun.file(join(dir, BUILT_MANIFEST_PATH)).text();
    expect(rawBuiltManifest).toContain('"pull_request.opened"');
    expect(rawBuiltManifest).toContain('"pull_request.synchronize"');
    const published = await runFs(readPublishedResourceProviderManifest(dir));
    expect(published).toEqual(manifest);
    await runFs(verifyBuiltManifestMatches({ rootDir: dir, expected: manifest }));
  });

  test("round-trips a built provider declaring permissionCapabilities and omits it where undeclared", async () => {
    const publicIndexUrl = pathToFileURL(resolve(import.meta.dir, "../../index.ts")).href;
    const dir = writeFixture(
      "package-registry-capabilities",
      `import { v } from "convex/values";
import { defineResourceProvider, defineResourceType, segmentedId } from ${JSON.stringify(publicIndexUrl)};

const packageId = segmentedId({
  parts: [
    { name: "organization", allowed: /^[a-z0-9-]+$/ },
    { name: "name", allowed: /^[a-z0-9._-]+$/ },
  ],
  ignoresCase: false,
  reach: "organization",
});

const scopeId = segmentedId({
  parts: [{ name: "organization", allowed: /^[a-z0-9-]+$/ }],
  ignoresCase: false,
  reach: "organization",
});

export const packageRegistry = defineResourceProvider({
  kind: "package-registry",
  resourceTypes: {
    package: defineResourceType({
      module: "packages",
      label: "Packages",
      description: "Published packages",
      spec: v.object({ organization: v.string(), name: v.string() }),
      resource: v.object({ id: v.string(), organization: v.string(), name: v.string() }),
      changes: v.object({}),
      parent: v.object({}),
      id: packageId,
      createdIn: { id: packageId, readId: packageId.fromParts, write: (_s, { parts }) => ({ organization: parts.organization, name: parts.name }) },
      listedIn: "everything",
      idAfterChanges: () => "unchanged",
      permissions: ["publish", "administer"],
      permissionCapabilities: {
        publish: ["Create new packages", "Register initial GitHub Actions trusted publishers"],
        administer: ["Update trusted publishers or visibility on existing packages", "Unpublish packages"],
      },
      requires: { create: "publish", get: "publish", list: "publish", update: "administer", remove: "administer" },
      operations: {},
    }),
    scope: defineResourceType({
      module: "scopes",
      label: "Scopes",
      description: "Registry scopes",
      spec: v.object({ organization: v.string() }),
      resource: v.object({ id: v.string(), organization: v.string() }),
      changes: v.object({}),
      parent: v.object({}),
      id: scopeId,
      createdIn: { id: scopeId, readId: scopeId.fromParts, write: (_s, { parts }) => ({ organization: parts.organization }) },
      listedIn: "everything",
      idAfterChanges: () => "unchanged",
      permissions: ["read"],
      requires: { create: "read", get: "read", list: "read", update: "read", remove: "read" },
      operations: {},
    }),
  },
});
`,
      "jive-resource-provider-package-registry",
    );

    const manifest = await runFs(
      inspectBuiltProvider({ rootDir: dir, packageName: "jive-resource-provider-package-registry", maybeConfiguredKind: Option.none() }),
    );
    const pkgType = Option.getOrThrow(Option.fromUndefinedOr(manifest.resourceTypes[0]));
    const scopeType = Option.getOrThrow(Option.fromUndefinedOr(manifest.resourceTypes[1]));
    expect(pkgType.permissionCapabilities).toEqual(
      Option.some({
        publish: ["Create new packages", "Register initial GitHub Actions trusted publishers"],
        administer: ["Update trusted publishers or visibility on existing packages", "Unpublish packages"],
      }),
    );
    expect(scopeType.permissionCapabilities).toEqual(Option.none());

    await runFs(writeResourceProviderManifest({ rootDir: dir, manifest }));
    const rawBuiltManifest = await Bun.file(join(dir, BUILT_MANIFEST_PATH)).text();
    expect(rawBuiltManifest).toContain('"permissionCapabilities"');
    expect(rawBuiltManifest).toContain('"Create new packages"');
    const published = await runFs(readPublishedResourceProviderManifest(dir));
    expect(published).toEqual(manifest);
    await runFs(verifyBuiltManifestMatches({ rootDir: dir, expected: manifest }));
  });
});
