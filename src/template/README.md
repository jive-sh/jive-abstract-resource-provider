# jive-resource-provider-example-provider

The Jive resource provider for `example-provider`. It declares the provider's resource types, ID formats, permissions,
optional cross-resource `setup` operations, and custom operations using
[`jive-abstract-resource-provider`](https://www.npmjs.com/package/jive-abstract-resource-provider), and
`jive-connector-<system>` packages implement it.

## Developing

```sh
bun install
bun run jive:cicd:build
bun run jive:cicd:audit
```

`jive-resource-provider cicd build` validates `package.json`, compiles the package, validates the exported provider
contract, writes the serialized `jive.resourceProvider` metadata into `dist/base/package.json`, and writes
`package.schema.json` (matching `bun run dev`). The audit validates `package.json` and `package.schema.json`,
type-checks, runs affected tests, lints and format-checks the code, and validates the built provider contract
(pass `--all` or set `JIVE_AUDIT_FULL=1` for a full audit;
[what it needs](https://github.com/jive-sh/jive-abstract-resource-provider#what-the-audit-needs)).
