import { describe, expect, test } from "bun:test";
import { Option, Result, Schema } from "effect";
import samplePackageJson from "../../template/package.json";
import { configuredKindOf, ResourceProviderPackageJsonSchema } from "./manifest";

const decode = Schema.decodeUnknownResult(ResourceProviderPackageJsonSchema);

describe("ResourceProviderPackageJsonSchema", () => {
  test("accepts the sample resource provider package.json in src/template/ without jive.cicd or jive:cicd:get-config", () => {
    const decoded = Result.getOrThrow(decode(samplePackageJson));
    expect(decoded.name).toBe("jive-resource-provider-example-provider");
    expect(Option.isNone(decoded.jive.cicd)).toBe(true);
    expect(configuredKindOf(decoded)).toEqual(Option.none());
  });

  test("accepts a legacy resource provider manifest defining jive:cicd:get-config and jive.cicd during transition", () => {
    const { "jive:cicd:build:plan": _buildPlan, ...otherScripts } = samplePackageJson.scripts;
    const legacy = {
      ...samplePackageJson,
      scripts: {
        "jive:cicd:get-config": "jive-resource-provider cicd get-config",
        ...otherScripts,
      },
      jive: {
        ...samplePackageJson.jive,
        cicd: {
          deploy: { verb: "Publish Tag", branches: { main: ["latest"] }, previews: false, sequentially: true },
          runsOnPullRequests: true,
          runsOn: "ubuntu-latest",
          requiredSecrets: ["NPM_TOKEN"],
        },
      },
    };
    const decoded = Result.getOrThrow(decode(legacy));
    expect(Option.isSome(decoded.jive.cicd)).toBe(true);
  });

  test("rejects manifests omitting jive:cicd:build:plan without jive.cicd, or omitting both build:plan and get-config", () => {
    const { "jive:cicd:build:plan": _buildPlan, ...otherScripts } = samplePackageJson.scripts;
    const messageFor = (packageJson: unknown) => Option.map(Result.getFailure(decode(packageJson)), ({ message }) => message);

    expect(
      messageFor({
        ...samplePackageJson,
        scripts: { "jive:cicd:get-config": "jive-resource-provider cicd get-config", ...otherScripts },
      }),
    ).toEqual(Option.some(expect.stringContaining('jive.cicd is required when scripts does not define "jive:cicd:build:plan"')));

    expect(messageFor({ ...samplePackageJson, scripts: otherScripts })).toEqual(
      Option.some(expect.stringContaining('scripts must define "jive:cicd:build:plan" (or legacy "jive:cicd:get-config")')),
    );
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
    expect(Result.isFailure(decode({ ...samplePackageJson, $schema: "./other.schema.json" }))).toBe(true);
  });
});
