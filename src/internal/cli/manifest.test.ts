import { describe, expect, test } from "bun:test";
import { Schema } from "effect";
import samplePackageJson from "../../template/package.json";
import { ResourceProviderPackageJsonSchema } from "./manifest";

describe("ResourceProviderPackageJsonSchema", () => {
  test("accepts the sample resource provider package.json in src/template/", () => {
    const decoded = Schema.decodeUnknownSync(ResourceProviderPackageJsonSchema)(samplePackageJson);
    expect(decoded.name).toBe("jive-resource-provider-example-provider");
  });

  test("accepts org-scoped resource providers with conventional name or jive.provider.kind", () => {
    const conventional = {
      ...samplePackageJson,
      name: "@acme/resource-provider-billing",
    };
    expect(() => Schema.decodeUnknownSync(ResourceProviderPackageJsonSchema)(conventional)).not.toThrow();

    const configured = {
      ...samplePackageJson,
      name: "@acme/billing-provider",
      jive: {
        ...samplePackageJson.jive,
        provider: { kind: "billing" },
      },
    };
    expect(() => Schema.decodeUnknownSync(ResourceProviderPackageJsonSchema)(configured)).not.toThrow();
  });

  test("rejects source manifests setting jive.resourceProvider, missing convex peer, or invalid package names", () => {
    const withGeneratedBlock = {
      ...samplePackageJson,
      jive: {
        ...samplePackageJson.jive,
        resourceProvider: { kind: "example-provider", exportName: "resourceProvider", resourceTypes: [] },
      },
    };
    expect(() => Schema.decodeUnknownSync(ResourceProviderPackageJsonSchema)(withGeneratedBlock)).toThrow();

    const withoutConvexPeer = {
      ...samplePackageJson,
      peerDependencies: { effect: "^4.0.0" },
    };
    expect(() => Schema.decodeUnknownSync(ResourceProviderPackageJsonSchema)(withoutConvexPeer)).toThrow();

    const badName = {
      ...samplePackageJson,
      name: "jive-abstract-resource-provider-example",
    };
    expect(() => Schema.decodeUnknownSync(ResourceProviderPackageJsonSchema)(badName)).toThrow();
  });
});
