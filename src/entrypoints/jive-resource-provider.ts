import { Effect, Runtime, pipe } from "effect";
import { BunRuntime, BunServices } from "@effect/platform-bun";
import { Cli, runDevServer } from "jive-abstract-library";
import { version } from "../../package.json";
import { cicd, validateCommand } from "../internal/cli/cicd";
import { genPackageJsonSchema } from "../internal/cli/manifest";

const jiveResourceProvider = Cli.make("jive-resource-provider", {
  cicd,
  validate: validateCommand,
  dev: Cli.command({
    description: "watch this resource provider package and keep its generated package.schema.json current while you work",
    *run() {
      yield* Effect.promise(() => runDevServer({ genPackageJsonSchema }));
    },
  }),
});

BunRuntime.runMain(
  pipe(
    Cli.run(jiveResourceProvider, { version }),
    Effect.provide(Cli.terminalLogger),
    Effect.provide(BunServices.layer),
  ),
  {
    // A pipeline step waits for the process, not for whatever the command leaves open.
    teardown: (exit, onExit) =>
      Runtime.defaultTeardown(exit, (code) => {
        onExit(code);
        process.exit(code);
      }),
  },
);
