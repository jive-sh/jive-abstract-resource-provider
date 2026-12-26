import { afterEach, describe, expect, test } from "bun:test";
import { BunFileSystem } from "@effect/platform-bun";
import { Effect, FileSystem, pipe } from "effect";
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

const runFs = <A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem>) =>
  Effect.runPromise(pipe(effect, Effect.provide(BunFileSystem.layer)));

const writeFixture = (name: string, entrySource: string): string => {
  const dir = join(SCRATCH_ROOT, name);
  mkdirSync(join(dir, BUILT_BASE_DIR, "dist"), { recursive: true });
  writeFileSync(join(dir, BUILT_MANIFEST_PATH), `${JSON.stringify({ name: `jive-resource-provider-${name}`, version: "0.1.0", files: ["dist", "src"] }, null, 2)}\n`);
  writeFileSync(join(dir, BUILT_ENTRY_PATH), entrySource);
  return dir;
};

describe("inspect-provider", () => {
  test("inspects a built provider, writes jive.resourceProvider, and verifies manifest equality", async () => {
    const publicIndexUrl = pathToFileURL(resolve(import.meta.dir, "../../index.ts")).href;
    const dir = writeFixture(
      "metrics",
      `import { v } from "convex/values";
import { defineResourceProvider, defineResourceType, segmentedId } from ${JSON.stringify(publicIndexUrl)};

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
      createdIn: { id: seriesId, read: seriesId.ofParts, write: (_s, { parts }) => ({ series: parts.series }) },
      listedIn: { id: null, read: () => "everything", write: (p) => p },
      idAfter: () => "unchanged",
      permissions: ["read", "write"],
      requires: { create: "write", get: "read", list: "read", update: "write", remove: "write" },
      operations: {
        query: { args: { from: v.number(), to: v.number() }, returns: v.array(v.number()), requires: "read" },
      },
    }),
  },
});
`,
    );

    const manifest = await runFs(inspectBuiltProvider({ rootDir: dir, packageName: "jive-resource-provider-metrics" }));
    expect(manifest.kind).toBe("metrics");
    expect(manifest.exportName).toBe("metrics");
    expect(manifest.resourceTypes[0]!.operations[0]!.name).toBe("query");

    await runFs(writeResourceProviderManifest({ rootDir: dir, manifest }));
    const published = await runFs(readPublishedResourceProviderManifest(dir));
    expect(published).toEqual(manifest);
    await runFs(verifyBuiltManifestMatches({ rootDir: dir, expected: manifest }));
  });

  test("fails when built provider violates contract or dist/base/package.json is stale", async () => {
    const dir = writeFixture(
      "broken",
      `export const broken = { kind: "wrong-kind", resourceTypes: {} };\n`,
    );
    await expect(
      runFs(inspectBuiltProvider({ rootDir: dir, packageName: "jive-resource-provider-broken" })),
    ).rejects.toThrow();
  });
});
