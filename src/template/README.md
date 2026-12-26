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

`jive-resource-provider cicd build` compiles the package, validates the exported provider contract, and writes the
serialized `jive.resourceProvider` metadata into `dist/base/package.json`. The audit type-checks, tests, lints and
format-checks the code, then checks that what was built is still what the contract says
([what it needs](https://github.com/jive-sh/jive-abstract-resource-provider#what-the-audit-needs)).
