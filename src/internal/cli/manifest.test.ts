import { describe, expect, test } from "bun:test";
import { Option, Result, Schema } from "effect";
import samplePackageJson from "../../template/package.json";
import { configuredKindOf, ResourceProviderPackageJsonSchema } from "./manifest";

const decode = Schema.decodeUnknownResult(ResourceProviderPackageJsonSchema);

describe("ResourceProviderPackageJsonSchema", () => {
  test("accepts the sample resource provider package.json in src/template/", () => {
    const decoded = Result.getOrThrow(decode(samplePackageJson));
    expect(decoded.name).toBe("jive-resource-provider-example-provider");
    expect(configuredKindOf(decoded)).toEqual(Option.none());
  });

  test("accepts org-scoped resource providers with conventional name or jive.provider.kind", () => {
    const conventional = {
      ...samplePackageJson,
      name: "@acme/resource-provider-billing",
    };
    expect(Result.map(decode(conventional), configuredKindOf)).toEqual(Result.succeed(Option.none()));

    const configured = {
      ...samplePackageJson,
      name: "@acme/billing-provider",
      jive: {
        ...samplePackageJson.jive,
        provider: { kind: "billing" },
      },
    };
    expect(Result.map(decode(configured), configuredKindOf)).toEqual(Result.succeed(Option.some("billing")));
  });

  test("rejects source manifests setting jive.resourceProvider, missing convex peer, or invalid package names", () => {
    const withGeneratedBlock = {
      ...samplePackageJson,
      jive: {
        ...samplePackageJson.jive,
        resourceProvider: { kind: "example-provider", exportName: "resourceProvider", resourceTypes: [] },
      },
    };
    expect(Result.isFailure(decode(withGeneratedBlock))).toBe(true);

    const { peerDependencies: _peerDependencies, ...withoutPeers } = samplePackageJson;
    const messageFor = (packageJson: unknown) => Option.map(Result.getFailure(decode(packageJson)), ({ message }) => message);
    const maybeMissingConvex = Option.some(expect.stringContaining('"convex" must be in peerDependencies: connectors and consumers share one Convex copy'));
    expect(messageFor({ ...samplePackageJson, peerDependencies: { effect: "^4.0.0" } })).toEqual(maybeMissingConvex);
    expect(messageFor(withoutPeers)).toEqual(maybeMissingConvex);
    expect(messageFor({ ...samplePackageJson, name: "jive-abstract-resource-provider-example" })).toEqual(
      Option.some(expect.stringContaining('resource provider package "jive-abstract-resource-provider-example" must be named "jive-resource-provider-<kind>"')),
    );
  });
});
