import { Array as Arr, Equal, Option, Predicate, Record, Result, Schema } from "effect";
import { isStrictCamelCase, JSON_ONLY_INPUT, LEGACY_INFERENCE, toCamelCase, toKebabCase } from "./cli-names";
import { getSegmentedIdExample, getSegmentedIdMetadata, isSafeId, matchesWhole, type IdFormat, type ParsedId, type SegmentedIdMetadata } from "./ids";
import {
  EVENT_NAME_PATTERN,
  isValidEventName,
  type EventDefinition,
  type OperationDefinition,
  type OperationExecution,
  type ResourceProviderDefinition,
  type ResourceTypeDefinition,
  type SetupDefinition,
} from "./provider";
import {
  isConvexValidator,
  SerializedObjectFieldSchema,
  SerializedValidatorSchema,
  serializePropertyValidators,
  serializeValidator,
  type SerializedValidator,
} from "./serializer";

/**
 * Contract validation and published manifest metadata (`jive.resourceProvider`) for resource provider packages.
 *
 * Mirroring `jive.connector` in `jive-abstract-connector`, a resource provider's build validates its exported
 * `ResourceProviderDefinition` and writes a serialized `jive.resourceProvider` block into `dist/base/package.json`
 * so the Jive CLI, organizations, and `@jive-sh/app` can inspect a provider's kind, export name, resource types,
 * permissions, and validator/operation schemas without importing or executing package code.
 */

/** The key under `jive` in the published package.json; a source package.json must not set it. */
export const RESOURCE_PROVIDER_MANIFEST_KEY = "resourceProvider";

/** Package name prefix for public ecosystem resource providers (`jive-resource-provider-<kind>`). */
export const RESOURCE_PROVIDER_PACKAGE_PREFIX = "jive-resource-provider-";

/** The five standard CRUD actions every resource type exposes; custom operations may not collide with them. */
export const STANDARD_CRUD_ACTIONS = ["create", "get", "list", "update", "remove"] as const;

/** The optional cross-resource deploy-time lifecycle action; custom operations may not collide with it. */
export const SETUP_ACTION = "setup" as const;

/** Arguments every connector call reserves; custom operations may not declare them (`spec` allowed with `authorizeOn: "createdIn"`). */
export const RESERVED_OPERATION_ARGUMENTS = [
  "id",
  "parts",
  "connection",
  "organization",
  "caller",
  "token",
  "ctx",
  "immutableIds",
  "maybeImmutableIds",
  "spec",
  "changes",
  "parent",
] as const;

const KIND_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const IDENTIFIER_PATTERN = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
// Older packages and references to their resources retain the wire grammar used before CLI metadata.
const LEGACY_RESOURCE_TYPE_NAME_PATTERN = /^(?:[A-Za-z_$][A-Za-z0-9_$]*|[a-z][a-z0-9]*(?:-[a-z0-9]+)+)$/;
const SCOPED_PACKAGE_PATTERN = /^@[^/]+\/.+$/;
const SCOPED_PROVIDER_SUFFIX_PREFIX = "resource-provider-";

const JS_RESERVED_WORDS = new Set([
  "await",
  "break",
  "case",
  "catch",
  "class",
  "const",
  "continue",
  "debugger",
  "default",
  "delete",
  "do",
  "else",
  "enum",
  "export",
  "extends",
  "false",
  "finally",
  "for",
  "function",
  "if",
  "implements",
  "import",
  "in",
  "instanceof",
  "interface",
  "let",
  "new",
  "null",
  "package",
  "private",
  "protected",
  "public",
  "return",
  "static",
  "super",
  "switch",
  "this",
  "throw",
  "true",
  "try",
  "typeof",
  "var",
  "void",
  "while",
  "with",
  "yield",
]);

const RESERVED_MODULE_NAMES = new Set(["connection"]);
const UNSAFE_PROPERTY_NAMES = new Set(["__proto__", "constructor", "prototype"]);

const isNonBlank = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;

const resourceTypeNameError = (value: string): Option.Option<string> => {
  if (!LEGACY_RESOURCE_TYPE_NAME_PATTERN.test(value)) return Option.some("must be an identifier or a lowercase kebab-case name starting with a letter");
  return UNSAFE_PROPERTY_NAMES.has(value) ? Option.some("cannot be a reserved Object property name") : Option.none();
};

const argumentNameError = (value: string): Option.Option<string> => {
  if (!IDENTIFIER_PATTERN.test(value)) return Option.some(`must be a valid JavaScript identifier matching ${IDENTIFIER_PATTERN.source}`);
  if (UNSAFE_PROPERTY_NAMES.has(value)) return Option.some("cannot be a reserved Object property name");
  return JS_RESERVED_WORDS.has(value) ? Option.some(`"${value}" is a reserved JavaScript keyword`) : Option.none();
};

const eventNameError = (value: string): Option.Option<string> => {
  if (!EVENT_NAME_PATTERN.test(value)) {
    return Option.some("must be non-empty dot-separated alphanumeric/underscore/hyphen segments without whitespace");
  }
  return UNSAFE_PROPERTY_NAMES.has(value) ? Option.some("cannot be a reserved Object property name") : Option.none();
};

export const KindSchema = Schema.String.check(Schema.isPattern(KIND_PATTERN)).annotate({
  description: 'A resource provider kind in lowercase kebab-case, e.g. "observability" or "object-store".',
});

export const IdentifierSchema = Schema.String.check(
  Schema.isPattern(IDENTIFIER_PATTERN),
  Schema.makeFilter((value: string) => (JS_RESERVED_WORDS.has(value) ? `"${value}" is a reserved JavaScript keyword` : true)),
);

export const ArgumentNameSchema = Schema.String.check(
  Schema.isPattern(IDENTIFIER_PATTERN),
  Schema.makeFilter((value: string) => {
    if (UNSAFE_PROPERTY_NAMES.has(value)) return `"${value}" is a reserved Object property name`;
    return JS_RESERVED_WORDS.has(value) ? `"${value}" is a reserved JavaScript keyword` : true;
  }),
).annotate({
  description: "An argument name matching non-reserved JavaScript identifier syntax and excluding Object prototype property names.",
});

export const ResourceTypeNameSchema = Schema.String.check(
  Schema.isPattern(LEGACY_RESOURCE_TYPE_NAME_PATTERN),
  Schema.makeFilter((value: string) => (UNSAFE_PROPERTY_NAMES.has(value) ? `"${value}" is a reserved Object property name` : true)),
).annotate({
  description:
    'A JavaScript identifier (including keywords) or a lowercase kebab-case name starting with a letter, such as "generative-inference". The names "__proto__", "constructor" and "prototype" are reserved.',
});

export const EventNameSchema = Schema.String.check(
  Schema.isPattern(EVENT_NAME_PATTERN),
  Schema.makeFilter((value: string) => (UNSAFE_PROPERTY_NAMES.has(value) ? `"${value}" is a reserved Object property name` : true)),
).annotate({
  description:
    'A non-empty dot-separated resource event name made of alphanumeric, underscore, or hyphen segments (e.g. "pull_request.opened" or "comment"). The names "__proto__", "constructor" and "prototype" are reserved.',
});

export const SerializedEventSchema = Schema.Struct({
  name: EventNameSchema,
  description: Schema.NonEmptyString,
  payload: SerializedValidatorSchema,
}).check(
  Schema.makeFilter((event) =>
    event.payload.type === "object" ? true : `events.${event.name}.payload must be a serialized object validator (got "${event.payload.type}")`,
  ),
);
export type SerializedEvent = typeof SerializedEventSchema.Type;

export const SerializedIdArgumentSchema = Schema.Struct({
  argument: Schema.NonEmptyString,
  resourceType: ResourceTypeNameSchema,
  permission: Schema.NonEmptyString,
});
export type SerializedIdArgument = typeof SerializedIdArgumentSchema.Type;

export const SerializedResourceArgumentSchema = Schema.Struct({
  argument: ArgumentNameSchema,
  provider: KindSchema,
  resourceType: ResourceTypeNameSchema,
  optional: Schema.Boolean,
});
export type SerializedResourceArgument = typeof SerializedResourceArgumentSchema.Type;

export const SerializedSetupSchema = Schema.Struct({
  requires: Schema.NonEmptyString,
  /** Set for a `setup` contract whose definition says `authorizeOn: "createdIn"`. */
  authorizeAt: Schema.OptionFromOptionalKey(Schema.Literal("createdIn")),
  resourceArguments: Schema.Array(SerializedResourceArgumentSchema),
  args: Schema.Record(Schema.String, SerializedObjectFieldSchema),
  returns: SerializedValidatorSchema,
}).check(
  Schema.makeFilter((setup) => {
    const seenResourceArgs = new Set<string>();
    for (const entry of setup.resourceArguments) {
      if (RESERVED_OPERATION_ARGUMENTS.some((reserved) => reserved === entry.argument)) {
        return `setup.resourceArguments.${entry.argument} collides with reserved call argument "${entry.argument}"`;
      }
      if (seenResourceArgs.has(entry.argument)) {
        return `setup.resourceArguments declares "${entry.argument}" more than once`;
      }
      seenResourceArgs.add(entry.argument);
    }
    for (const argument of Object.keys(setup.args)) {
      const maybeNameError = argumentNameError(argument);
      if (Option.isSome(maybeNameError)) {
        return `setup.args.${argument} ${maybeNameError.value}`;
      }
      if (seenResourceArgs.has(argument)) {
        return `setup.args.${argument} collides with setup.resourceArguments.${argument}`;
      }
      if (argument === "spec" && Option.isSome(setup.authorizeAt)) continue;
      if (RESERVED_OPERATION_ARGUMENTS.some((reserved) => reserved === argument)) {
        return `setup.args.${argument} collides with reserved call argument "${argument}"`;
      }
    }
    return true;
  }),
);
export type SerializedSetup = typeof SerializedSetupSchema.Type;

export const OperationExecutionSchema = Schema.Literals(["action", "mutation", "query"]).annotate({
  description:
    'How a custom resource operation executes in a Convex connector component ("action", "mutation", or "query"). Defaults to "action" when omitted.',
});

export const SerializedOperationSchema = Schema.Struct({
  name: IdentifierSchema,
  requires: Schema.NonEmptyString,
  /** Set for an operation whose definition says `authorizeOn: "createdIn"`. */
  authorizeAt: Schema.OptionFromOptionalKey(Schema.Literal("createdIn")),
  /** Set for an operation whose execution kind is non-default (`"mutation"` or `"query"`); absent means `"action"`. */
  execution: Schema.OptionFromOptionalKey(OperationExecutionSchema),
  /** Set when a `"query"` operation supports reactive live subscriptions (`watchable: true`). */
  watchable: Schema.OptionFromOptionalKey(Schema.Boolean),
  idArguments: Schema.Array(SerializedIdArgumentSchema),
  args: Schema.Record(Schema.String, SerializedObjectFieldSchema),
  returns: SerializedValidatorSchema,
}).check(
  Schema.makeFilter((operation) => {
    const effectiveExecution = Option.getOrElse(operation.execution, () => "action" as const);
    if (Option.isSome(operation.watchable) && effectiveExecution !== "query") {
      return `operations.${operation.name}.watchable is only allowed when execution is "query"`;
    }
    return true;
  }),
);
export type SerializedOperation = typeof SerializedOperationSchema.Type;

const CliName = Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9]*(?:-[a-z][a-z0-9]+)*$/));

/** Maps wire keys to the CLI spellings for one resource. Old provider packages omit the entire block. */
export const ResourceCliNamesSchema = Schema.Struct({
  name: CliName,
  actions: Schema.Record(Schema.String, Schema.Struct({ name: CliName, args: Schema.Record(Schema.String, CliName) })),
});
export type ResourceCliNames = typeof ResourceCliNamesSchema.Type;

interface ActionInput {
  readonly name: string;
  readonly fields: SerializedOperation["args"];
  readonly extra: ReadonlyArray<string>;
}

interface ResourceInputs {
  readonly name: string;
  readonly spec: SerializedValidator;
  readonly changes: SerializedValidator;
  readonly parent: SerializedValidator;
  readonly operations: ReadonlyArray<SerializedOperation>;
  readonly setup: Option.Option<SerializedSetup>;
}

const reservedOperationError = ({ name, typeLabel }: { readonly name: string; readonly typeLabel: string }): Option.Option<string> => {
  if (STANDARD_CRUD_ACTIONS.some((action) => action === name)) return Option.some(`collides with standard CRUD action "${name}"`);
  if (name === "resolve") return Option.some(`collides with standard action "${name}"`);
  if (name === SETUP_ACTION) {
    return Option.some(`collides with reserved lifecycle action "${SETUP_ACTION}"; declare setup on ${typeLabel}.${SETUP_ACTION} instead`);
  }
  return Option.none();
};

const isReservedArgument = (argument: string, { authorizeOn }: Pick<OperationDefinition, "authorizeOn">): boolean =>
  RESERVED_OPERATION_ARGUMENTS.some((reserved) => reserved === argument) && !(argument === "spec" && authorizeOn === "createdIn");

// Only the first level of CRUD input objects becomes flags. A scalar keeps the wrapper's own name.
const wrapperFields = ({
  key,
  validator,
}: {
  readonly key: "spec" | "parent" | "changes";
  readonly validator: SerializedValidator;
}): SerializedOperation["args"] => {
  if (validator.type === "object") return validator.value;
  if (key === "parent" && validator.type === "null") return {};
  return { [key]: { fieldType: validator, optional: false } };
};

const actionInputs = ({ kind, type }: { readonly kind: string; readonly type: ResourceInputs }): ReadonlyArray<ActionInput> => {
  const inputs: ReadonlyArray<ActionInput> = [
    { name: "create", fields: wrapperFields({ key: "spec", validator: type.spec }), extra: [] },
    { name: "get", fields: {}, extra: ["id"] },
    { name: "list", fields: wrapperFields({ key: "parent", validator: type.parent }), extra: [] },
    { name: "update", fields: wrapperFields({ key: "changes", validator: type.changes }), extra: ["id"] },
    { name: "remove", fields: {}, extra: ["id"] },
    ...type.operations.map(({ name, args }) => ({ name, fields: args, extra: ["id"] })),
    ...Option.toArray(type.setup).map(({ resourceArguments, args }) => ({
      name: SETUP_ACTION,
      fields: args,
      extra: ["id", ...resourceArguments.map(({ argument }) => argument)],
    })),
  ];
  if (kind !== JSON_ONLY_INPUT.kind || type.name !== JSON_ONLY_INPUT.resource) return inputs;
  return inputs.map((action) =>
    action.name === JSON_ONLY_INPUT.action ? { ...action, fields: Record.remove(action.fields, JSON_ONLY_INPUT.argument) } : action,
  );
};

const argumentNames = ({ fields, extra }: ActionInput): ReadonlyArray<string> => [...extra, ...Object.keys(fields)];

const cliNames = ({ name, actions }: { readonly name: string; readonly actions: ReadonlyArray<ActionInput> }): ResourceCliNames => ({
  name: toKebabCase(name),
  actions: Object.fromEntries(
    actions.map(
      (action) =>
        [
          action.name,
          {
            name: toKebabCase(action.name),
            args: Object.fromEntries(argumentNames(action).map((argument) => [argument, toKebabCase(argument)])),
          },
        ] as const,
    ),
  ),
});

const acceptsBoolean = (validator: SerializedValidator): boolean =>
  validator.type === "boolean" || (validator.type === "union" && validator.value.some(acceptsBoolean));

const RESERVED_FLAGS = new Set(["connector", "workflow", "input", "connection", "caller"]);

const checkCliNames = ({ kind, type, cli }: { readonly kind: string; readonly type: ResourceInputs; readonly cli: ResourceCliNames }): string | true => {
  const path = `resourceTypes.${type.name}`;
  const actions = actionInputs({ kind, type });
  const seen = new Set<string>();
  for (const action of actions) {
    const label = `${path}.cli.actions.${action.name}`;
    const maybeEntry = Record.get(cli.actions, action.name);
    if (Option.isNone(maybeEntry)) return `${label} is missing`;
    const entry = maybeEntry.value;
    if (seen.has(entry.name)) return `${label} collides with another action named "${entry.name}"`;
    seen.add(entry.name);
    if (UNSAFE_PROPERTY_NAMES.has(action.name) || toCamelCase(entry.name) !== action.name) return `${label} does not match the wire name`;

    const names = argumentNames(action);
    const flags = new Set(RESERVED_FLAGS);
    for (const argument of names) {
      const maybeFlag = Record.get(entry.args, argument);
      if (Option.isNone(maybeFlag)) return `${label}.args.${argument} is missing`;
      const flag = maybeFlag.value;
      if (UNSAFE_PROPERTY_NAMES.has(argument) || toCamelCase(flag) !== argument) return `${label}.args.${argument} does not match the wire name`;
      if (flags.has(flag)) return `${label}.args.${argument} collides with --${flag}`;
      flags.add(flag);
      if (Option.exists(Record.get(action.fields, argument), ({ fieldType }) => acceptsBoolean(fieldType))) {
        if (flags.has(`no-${flag}`)) return `${label}.args.${argument} collides with --no-${flag}`;
        flags.add(`no-${flag}`);
      }
    }
    if (Object.keys(entry.args).length !== names.length) return `${label}.args contains undeclared arguments`;
  }
  return Object.keys(cli.actions).length === actions.length ? true : `${path}.cli.actions contains undeclared actions`;
};

export const SerializedResourceTypeSchema = Schema.Struct({
  name: ResourceTypeNameSchema,
  cli: Schema.optionalKey(ResourceCliNamesSchema),
  module: IdentifierSchema,
  label: Schema.NonEmptyString,
  description: Schema.NonEmptyString,
  permissions: Schema.Array(Schema.NonEmptyString),
  /** Optional plain-English bulleted capabilities enabled by each permission; omitted in published JSON when empty. */
  permissionCapabilities: Schema.OptionFromOptionalKey(Schema.Record(Schema.String, Schema.Array(Schema.NonEmptyString))),
  requires: Schema.Struct({
    create: Schema.NonEmptyString,
    get: Schema.NonEmptyString,
    list: Schema.NonEmptyString,
    update: Schema.NonEmptyString,
    remove: Schema.NonEmptyString,
  }),
  spec: SerializedValidatorSchema,
  resource: SerializedValidatorSchema,
  changes: SerializedValidatorSchema,
  parent: SerializedValidatorSchema,
  /** The parts of a `segmentedId`; none for a type whose id has a format of its own. */
  idParts: Schema.OptionFromOptionalKey(Schema.Array(Schema.NonEmptyString)),
  /** Optional cross-resource deploy-time `setup` contract; none when the resource type declares no `setup`. */
  setup: Schema.OptionFromOptionalKey(SerializedSetupSchema),
  operations: Schema.Array(SerializedOperationSchema),
  /** Optional typed events emitted by this resource type; omitted in published JSON when empty. */
  events: Schema.OptionFromOptionalKey(Schema.Array(SerializedEventSchema)),
}).check(
  Schema.makeFilter((resourceType) => {
    const maybeCli = Option.fromUndefinedOr(resourceType.cli);
    if (Option.isSome(maybeCli)) {
      const { name, operations } = resourceType;
      const cli = maybeCli.value;
      const typeLabel = `resourceTypes.${name}`;
      if (name === LEGACY_INFERENCE.name ? cli.name !== name : toCamelCase(cli.name) !== name) {
        return `${typeLabel}.cli.name does not match the wire name`;
      }
      for (const operation of operations) {
        const label = `${typeLabel}.operations.${operation.name}`;
        const maybeError = reservedOperationError({ name: operation.name, typeLabel });
        if (Option.isSome(maybeError)) return `${label} ${maybeError.value}`;
        const authorizeOn = Option.isSome(operation.authorizeAt) ? "createdIn" : "resource";
        for (const argument of Object.keys(operation.args)) {
          if (isReservedArgument(argument, { authorizeOn })) return `${label}.args.${argument} collides with reserved call argument "${argument}"`;
        }
      }
    }
    if (Option.isSome(resourceType.events)) {
      const seen = new Set<string>();
      for (const event of resourceType.events.value) {
        if (seen.has(event.name)) return `events declares "${event.name}" more than once`;
        seen.add(event.name);
      }
    }
    if (Option.isSome(resourceType.permissionCapabilities)) {
      const capabilities = resourceType.permissionCapabilities.value;
      const entries = Object.entries(capabilities);
      if (entries.length === 0) {
        return "permissionCapabilities must not be empty when present";
      }
      const declaredPermissions = new Set(resourceType.permissions);
      for (const [permission, items] of entries) {
        if (UNSAFE_PROPERTY_NAMES.has(permission)) {
          return `permissionCapabilities.${permission} cannot be a reserved Object property name`;
        }
        if (!declaredPermissions.has(permission)) {
          return `permissionCapabilities names ${JSON.stringify(permission)}, which is not in permissions (${resourceType.permissions.join(", ")})`;
        }
        if (items.length === 0) {
          return `permissionCapabilities.${permission} must be a non-empty array of non-blank strings`;
        }
        for (const item of items) {
          if (!isNonBlank(item)) {
            return `permissionCapabilities.${permission} contains a blank capability description`;
          }
        }
      }
      for (const permission of resourceType.permissions) {
        if (!Record.has(capabilities, permission)) {
          return `permissionCapabilities is missing an entry for declared permission "${permission}"`;
        }
      }
    }
    return true;
  }),
);
export type SerializedResourceType = typeof SerializedResourceTypeSchema.Type;

/** The `jive.resourceProvider` metadata written into a resource provider's published package.json. */
export const ResourceProviderManifestSchema = Schema.Struct({
  kind: KindSchema,
  exportName: IdentifierSchema,
  resourceTypes: Schema.Array(SerializedResourceTypeSchema),
}).check(
  Schema.makeFilter(({ kind, resourceTypes }) => {
    if (resourceTypes.every((type) => Option.isNone(Option.fromUndefinedOr(type.cli)))) return true;
    const owners = new Map<string, string>();
    for (const type of resourceTypes) {
      const { name } = type;
      const maybeCli = Option.fromUndefinedOr(type.cli);
      if (Option.isNone(maybeCli)) return `resourceTypes.${name}.cli is missing`;
      const cli = maybeCli.value;
      if (name === LEGACY_INFERENCE.name && kind !== LEGACY_INFERENCE.kind) return `resourceTypes.${name} must use strict camelCase`;
      const checked = checkCliNames({ kind, type, cli });
      if (checked !== true) return checked;
      const maybeOwner = Option.fromUndefinedOr(owners.get(cli.name));
      if (Option.isSome(maybeOwner)) return `resourceTypes.${name} collides with resourceTypes.${maybeOwner.value} on CLI name "${cli.name}"`;
      owners.set(cli.name, name);
    }
    return true;
  }),
);
export type ResourceProviderManifest = typeof ResourceProviderManifestSchema.Type;

const isValidIdentifier = (value: string): boolean => IDENTIFIER_PATTERN.test(value) && !JS_RESERVED_WORDS.has(value);

/** Whether a built provider really holds a list where its type says so. `Array.isArray` itself would make its items `any`. */
const isList = (value: unknown): boolean => Array.isArray(value);

/** Checks a resource type key, including keys used in setup and operation references. */
export const isValidResourceTypeName = (value: unknown): value is string => typeof value === "string" && Option.isNone(resourceTypeNameError(value));

/** Checks whether a value is a valid argument name (non-reserved JS identifier, excluding Object prototype keys). */
export const isValidArgumentName = (value: unknown): value is string => typeof value === "string" && Option.isNone(argumentNameError(value));

export { isValidEventName };

/** Checks whether an exported value has the top-level shape of a `ResourceProviderDefinition`. */
export const isResourceProviderDefinition = (value: unknown): value is ResourceProviderDefinition =>
  Predicate.isObject(value) && typeof value["kind"] === "string" && Predicate.isObject(value["resourceTypes"]);

/**
 * Resolves the required `provider.kind` for a resource provider package name. `maybeConfiguredKind` is what its
 * package.json sets as `jive.provider.kind`.
 *
 * - Ecosystem packages must be named `jive-resource-provider-<kind>`, and `provider.kind` must equal `<kind>`.
 * - Org-scoped packages (`@<org>/...`) either match `@<org>/resource-provider-<kind>` or declare `jive.provider.kind`.
 */
export const expectedKindForPackageName = (input: {
  readonly packageName: string;
  readonly maybeConfiguredKind: Option.Option<string>;
}): Result.Result<string, string> => {
  const { packageName, maybeConfiguredKind } = input;
  const maybeInvalidKind = Option.filter(maybeConfiguredKind, (kind) => !KIND_PATTERN.test(kind));
  if (Option.isSome(maybeInvalidKind)) {
    return Result.fail(
      `configured provider kind ${JSON.stringify(maybeInvalidKind.value)} must be lowercase kebab-case (e.g. "observability" or "object-store")`,
    );
  }

  if (SCOPED_PACKAGE_PATTERN.test(packageName)) {
    if (Option.isSome(maybeConfiguredKind)) return Result.succeed(maybeConfiguredKind.value);
    const unscoped = packageName.slice(packageName.indexOf("/") + 1);
    const derived = unscoped.slice(SCOPED_PROVIDER_SUFFIX_PREFIX.length);
    if (unscoped.startsWith(SCOPED_PROVIDER_SUFFIX_PREFIX) && KIND_PATTERN.test(derived)) return Result.succeed(derived);
    return Result.fail(
      `scoped resource provider package "${packageName}" must be named "@<org>/${SCOPED_PROVIDER_SUFFIX_PREFIX}<kind>"` +
        ` (with lowercase kebab-case <kind>) or configure jive.provider.kind in package.json`,
    );
  }

  if (!packageName.startsWith(RESOURCE_PROVIDER_PACKAGE_PREFIX)) {
    return Result.fail(
      `resource provider package "${packageName}" must be named "${RESOURCE_PROVIDER_PACKAGE_PREFIX}<kind>"` +
        ` (or be org-scoped as "@<org>/${SCOPED_PROVIDER_SUFFIX_PREFIX}<kind>")`,
    );
  }
  const derived = packageName.slice(RESOURCE_PROVIDER_PACKAGE_PREFIX.length);
  if (!KIND_PATTERN.test(derived)) {
    return Result.fail(`resource provider package "${packageName}" has invalid kind suffix ${JSON.stringify(derived)}: must be lowercase kebab-case`);
  }
  return Option.match(maybeConfiguredKind, {
    onNone: () => Result.succeed(derived),
    onSome: (kind) =>
      kind === derived
        ? Result.succeed(derived)
        : Result.fail(`jive.provider.kind ("${kind}") disagrees with package name "${packageName}" (expected "${derived}")`),
  });
};

const UNSAFE_SINGLE_SEGMENTS = ["", ".", "..", "*", "a*b", "a\\b", "a?b", "a#b", "a%20b", "a b", "a\nb", "a\tb", "a\x00b", "héllo", "a/b"] as const;

const UNSAFE_RAW_IDS = [
  "",
  ".",
  "..",
  "*",
  "a*b",
  "../etc/passwd",
  "a/..",
  "a/.",
  "a//b",
  "/a",
  "a/",
  "a\\b",
  "a?b",
  "a#b",
  "a%20b",
  "a b",
  "a\nb",
  "a\x00b",
  "héllo",
  "a/*",
  "a/b/*",
  "a/b/..",
  "a/b/c/*",
] as const;

const SAMPLE_CANDIDATES = [
  "a",
  "ab",
  "abc",
  "a1",
  "a-1",
  "a_1",
  "a.1",
  "0",
  "1",
  "123",
  "default",
  "example",
  "us-east-1",
  "A",
  "AB",
  "A1",
  "00000000-0000-0000-0000-000000000000",
  "@acme",
] as const;

/** Every single printable safe ASCII character and short repeats of it, for narrow single-character and digit patterns. */
const SAFE_CHARACTER_REPEATS = Arr.range(0x21, 0x7e)
  .map((code) => String.fromCharCode(code))
  .filter((character) => !/[\\/%*?#]/.test(character))
  .flatMap((character) => [1, 2, 3, 4, 8].map((times) => character.repeat(times)));

const findSampleForRegex = (pattern: RegExp): Option.Option<string> =>
  Arr.findFirst([...SAMPLE_CANDIDATES, ...SAFE_CHARACTER_REPEATS], (candidate) => matchesWhole(pattern, candidate));

/** Where a check reports what is wrong with the part of a provider it looks at. */
interface Checked {
  /** What the part is called in a problem, e.g. `resourceTypes.monitor.id`. */
  readonly label: string;
  readonly problems: Array<string>;
}

const isIdFormat = (value: unknown): value is IdFormat =>
  Predicate.isObject(value) && typeof value["parseId"] === "function" && typeof value["fromParts"] === "function";

/**
 * Checks a `segmentedId` format on an id made of valid samples: each unsafe text in place of one part, then a round trip.
 * The samples are the format's own example, or else texts its patterns fit. A part with neither is a problem of its own,
 * since nothing here would show what the format lets through.
 */
const checkSegmentedId = (input: Checked & { readonly format: IdFormat; readonly metadata: SegmentedIdMetadata }): void => {
  const { format, metadata, label, problems } = input;
  const maybeExample = getSegmentedIdExample(format);
  const maybeSampleOf = ({ name, allowed }: SegmentedIdMetadata["parts"][number]) =>
    Option.match(maybeExample, { onNone: () => findSampleForRegex(allowed), onSome: (example) => Record.get(example, name) });
  const samples = metadata.parts.flatMap((part) => Option.toArray(Option.map(maybeSampleOf(part), (text) => ({ name: part.name, text }))));
  for (const { name, allowed } of metadata.parts.filter((part) => Option.isNone(maybeSampleOf(part)))) {
    problems.push(
      `${label} can't be checked: no sample fits the pattern ${allowed} of its part "${name}"; define it with segmentedIdWithExample, which takes an example`,
    );
  }
  if (samples.length < metadata.parts.length) return;
  const validParts = Object.fromEntries(samples.map(({ name, text }) => [name, text]));

  for (const { name: part } of metadata.parts) {
    for (const unsafe of UNSAFE_SINGLE_SEGMENTS) {
      if (Option.isSome(format.fromParts({ ...validParts, [part]: unsafe }))) {
        problems.push(`${label}.fromParts accepted unsafe value ${JSON.stringify(unsafe)} for part "${part}"`);
      }
      if (unsafe.includes("/")) continue;
      const probe = samples.map(({ name, text }) => (name === part ? unsafe : text)).join("/");
      if (Option.isSome(format.parseId(probe))) {
        problems.push(`${label}.parseId(${JSON.stringify(probe)}) accepted unsafe value ${JSON.stringify(unsafe)} for part "${part}"`);
      }
    }
  }

  const maybeParsed = format.fromParts(validParts);
  if (Option.isNone(maybeParsed)) {
    problems.push(`${label}.fromParts rejected a sample matching every part pattern (${JSON.stringify(validParts)})`);
    return;
  }
  const parsed = maybeParsed.value;
  if (!isSafeId(parsed)) problems.push(`${label}.fromParts produced an id that fails isSafeId (${JSON.stringify(parsed.id)})`);
  const maybeReparsed = format.parseId(parsed.id);
  if (Option.isNone(maybeReparsed)) {
    problems.push(`${label}.parseId(${JSON.stringify(parsed.id)}) failed to round-trip an id produced by fromParts`);
    return;
  }
  const reparsed = maybeReparsed.value;
  const isSamePlace = (other: ParsedId): boolean => other.id === parsed.id && other.reach === parsed.reach;
  if (!isSamePlace(reparsed)) {
    problems.push(`${label} did not round-trip id/reach identically (${JSON.stringify(parsed.id)} -> ${JSON.stringify(reparsed.id)})`);
  }
  if (!metadata.ignoresCase && !Equal.equals(reparsed.parts, parsed.parts)) {
    problems.push(`${label} did not round-trip parts identically (${JSON.stringify(parsed.parts)} -> ${JSON.stringify(reparsed.parts)})`);
  }
  if (!Option.exists(format.fromParts(reparsed.parts), isSamePlace)) {
    problems.push(`${label}.fromParts(parseId(id).parts) did not rebuild the same id (${JSON.stringify(parsed.id)})`);
  }
};

/** Checks one id format, and answers with its parts when `segmentedId` made it. */
const validateIdFormat = (input: Checked & { readonly format: unknown }): Option.Option<SegmentedIdMetadata> => {
  const { format, label, problems } = input;
  if (!isIdFormat(format)) {
    problems.push(`${label} must be an IdFormat with parseId and fromParts functions`);
    return Option.none();
  }

  for (const raw of UNSAFE_RAW_IDS) {
    const parsed = Result.try({ try: () => format.parseId(raw), catch: (error) => (error instanceof Error ? error.message : String(error)) });
    if (Result.isFailure(parsed)) {
      problems.push(`${label}.parseId(${JSON.stringify(raw)}) threw instead of returning none: ${parsed.failure}`);
    } else if (Option.isSome(parsed.success)) {
      problems.push(`${label}.parseId(${JSON.stringify(raw)}) accepted an unsafe id (returned ${JSON.stringify(parsed.success.value.id)})`);
    }
  }

  const maybeMetadata = getSegmentedIdMetadata(format);
  if (Option.isNone(maybeMetadata)) return Option.none();
  const metadata = maybeMetadata.value;
  if (metadata.parts.length === 0) {
    problems.push(`${label} segmentedId must declare at least one part`);
    return maybeMetadata;
  }
  const seenParts = new Set<string>();
  for (const { name } of metadata.parts) {
    if (name.length === 0) problems.push(`${label} segmentedId contains an empty part name`);
    if (seenParts.has(name)) problems.push(`${label} segmentedId declares duplicate part "${name}"`);
    seenParts.add(name);
  }
  if (!seenParts.has(metadata.reach)) {
    problems.push(`${label} segmentedId reach "${metadata.reach}" is not one of its parts (${[...seenParts].join(", ")})`);
    return maybeMetadata;
  }
  checkSegmentedId({ format, metadata, label, problems });
  return maybeMetadata;
};

const isRequiredObjectValidator = (value: unknown): boolean => isConvexValidator(value) && value.kind === "object" && value.isOptional === "required";

/** The value of a serialization, whose failure becomes a problem. */
const valueOrProblem = <Value>(result: Result.Result<Value, string>, problems: Array<string>): Option.Option<Value> =>
  Result.match(result, {
    onFailure: (problem) => {
      problems.push(problem);
      return Option.none();
    },
    onSuccess: Option.some,
  });

const validateModule = (input: Checked & { readonly typeName: string; readonly module: string; readonly moduleOwners: Map<string, string> }): void => {
  const { label, problems, typeName, module, moduleOwners } = input;
  if (typeof module !== "string" || !isValidIdentifier(module)) {
    problems.push(`${label}.module (${JSON.stringify(module)}) must be a valid non-reserved JavaScript identifier`);
  } else if (RESERVED_MODULE_NAMES.has(module)) {
    problems.push(`${label}.module cannot be "${module}", which is reserved by every connector`);
  } else {
    const maybeOwner = Option.fromUndefinedOr(moduleOwners.get(module));
    if (Option.isSome(maybeOwner)) {
      problems.push(`${label}.module "${module}" collides with resourceTypes.${maybeOwner.value}.module`);
    } else {
      moduleOwners.set(module, typeName);
    }
  }
};

/** Checks what `create` or a listing is decided on: its own id format, unless that is the type's, and its two functions. */
const validatePlace = (
  input: Checked & { readonly place: { readonly id: IdFormat; readonly readId: unknown; readonly write: unknown }; readonly typeId: IdFormat },
): void => {
  const { label, problems, place, typeId } = input;
  if (place.id !== typeId) validateIdFormat({ format: place.id, label: `${label}.id`, problems });
  if (typeof place.readId !== "function") problems.push(`${label}.readId must be a function`);
  if (typeof place.write !== "function") problems.push(`${label}.write must be a function`);
};

const validatePermissions = (input: Checked & { readonly permissions: ReadonlyArray<string> }): ReadonlyArray<string> => {
  const { label, problems, permissions } = input;
  if (!isList(permissions) || permissions.length === 0) {
    problems.push(`${label}.permissions must be a non-empty array of strings`);
    return [];
  }
  const valid = new Set<string>();
  for (const permission of permissions) {
    if (!isNonBlank(permission)) {
      problems.push(`${label}.permissions contains an empty or non-string permission`);
    } else if (valid.has(permission)) {
      problems.push(`${label}.permissions lists "${permission}" more than once`);
    } else {
      valid.add(permission);
    }
  }
  return [...valid];
};

const validateRequires = (
  input: Checked & { readonly requires: ResourceTypeDefinition["requires"]; readonly permissions: ReadonlyArray<string> },
): Option.Option<SerializedResourceType["requires"]> => {
  const { label, problems, requires, permissions } = input;
  if (!Predicate.isObject(requires)) {
    problems.push(`${label}.requires must map create, get, list, update, and remove to permissions`);
    return Option.none();
  }
  const permissionFor = (action: (typeof STANDARD_CRUD_ACTIONS)[number]): Option.Option<string> => {
    const permission = requires[action];
    if (typeof permission !== "string" || permission.length === 0) {
      problems.push(`${label}.requires.${action} must be a permission name`);
      return Option.none();
    }
    if (!permissions.includes(permission)) {
      problems.push(`${label}.requires.${action} names "${permission}", which is not in ${label}.permissions (${permissions.join(", ")})`);
      return Option.none();
    }
    return Option.some(permission);
  };
  return Option.all({
    create: permissionFor("create"),
    get: permissionFor("get"),
    list: permissionFor("list"),
    update: permissionFor("update"),
    remove: permissionFor("remove"),
  });
};

const isUnknownList = Schema.is(Schema.Array(Schema.Unknown));

/** A type's pinned permissions, where it names any: a list of its own permissions, each named once. */
const validatePinnedPermissions = (input: Checked & { readonly maybePinned: Option.Option<unknown>; readonly permissions: ReadonlyArray<string> }): void => {
  const { label, problems, maybePinned, permissions } = input;
  if (Option.isNone(maybePinned)) return;
  const pinned = maybePinned.value;
  if (!isUnknownList(pinned)) {
    problems.push(`${label}.pinnedPermissions must be an array of permission names`);
    return;
  }
  const seen = new Set<unknown>();
  for (const permission of pinned) {
    if (typeof permission !== "string" || !permissions.includes(permission)) {
      problems.push(`${label}.pinnedPermissions names ${JSON.stringify(permission)}, which is not in ${label}.permissions (${permissions.join(", ")})`);
    } else if (seen.has(permission)) {
      problems.push(`${label}.pinnedPermissions lists "${permission}" more than once`);
    }
    seen.add(permission);
  }
};

/** A type's permission capabilities, where it declares any: complete coverage of its permissions, each a non-empty list of non-blank strings. */
const validatePermissionCapabilities = (
  input: Checked & {
    readonly maybeCapabilities: Option.Option<unknown>;
    readonly permissions: ReadonlyArray<string>;
  },
): Option.Option<Readonly<Record<string, ReadonlyArray<string>>>> => {
  const { label, problems, maybeCapabilities, permissions } = input;
  const maybeRaw = Option.flatMap(maybeCapabilities, Option.fromUndefinedOr);
  if (Option.isNone(maybeRaw)) return Option.none();
  const raw = maybeRaw.value;
  if (!Predicate.isObject(raw) || Array.isArray(raw)) {
    problems.push(`${label}.permissionCapabilities must be a record mapping each permission to a non-empty array of strings`);
    return Option.none();
  }
  const entries = Object.entries<unknown>(raw);
  if (entries.length === 0) return Option.none();

  const declaredPermissions = new Set(permissions);
  const serialized: Record<string, ReadonlyArray<string>> = {};
  let valid = true;

  for (const [permission, rawItems] of entries) {
    if (UNSAFE_PROPERTY_NAMES.has(permission)) {
      problems.push(`${label}.permissionCapabilities.${permission} cannot be a reserved Object property name`);
      valid = false;
      continue;
    }
    if (!declaredPermissions.has(permission)) {
      problems.push(`${label}.permissionCapabilities names ${JSON.stringify(permission)}, which is not in ${label}.permissions (${permissions.join(", ")})`);
      valid = false;
    }
    if (!isUnknownList(rawItems) || rawItems.length === 0) {
      problems.push(`${label}.permissionCapabilities.${permission} must be a non-empty array of non-blank strings`);
      valid = false;
      continue;
    }
    const items: Array<string> = [];
    let itemsValid = true;
    for (const item of rawItems) {
      if (!isNonBlank(item)) {
        problems.push(`${label}.permissionCapabilities.${permission} contains an empty or non-string capability`);
        itemsValid = false;
        valid = false;
      } else {
        items.push(item);
      }
    }
    if (itemsValid && declaredPermissions.has(permission)) {
      serialized[permission] = items;
    }
  }

  for (const permission of permissions) {
    if (!Record.has(raw, permission)) {
      problems.push(`${label}.permissionCapabilities is missing an entry for declared permission "${permission}"`);
      valid = false;
    }
  }

  return valid ? Option.some(serialized) : Option.none();
};

/** The permissions each resource type has, by its name: what an operation's `idArguments` may ask for. */
type PermissionsByType = ReadonlyMap<string, ReadonlySet<string>>;

const isIdArgument = Schema.is(Schema.Struct({ argument: Schema.String, resourceType: Schema.String, permission: Schema.String }));

const validateIdArguments = (
  input: Checked & { readonly operation: OperationDefinition; readonly permissionsByType: PermissionsByType },
): ReadonlyArray<SerializedIdArgument> => {
  const { label, problems, operation, permissionsByType } = input;
  if (!isList(operation.idArguments)) {
    problems.push(`${label}.idArguments must be an array`);
    return [];
  }
  const seen = new Set<string>();
  const serialized: Array<SerializedIdArgument> = [];
  for (const idArgument of operation.idArguments) {
    if (!isIdArgument(idArgument)) {
      problems.push(`${label}.idArguments contains a malformed entry`);
      continue;
    }
    const { argument, resourceType, permission } = idArgument;
    if (seen.has(argument)) {
      problems.push(`${label}.idArguments declares "${argument}" more than once`);
      continue;
    }
    seen.add(argument);
    const isText = (validator: unknown): boolean => isConvexValidator(validator) && validator.kind === "string";
    if (!Predicate.isObject(operation.args) || !Option.exists(Record.get(operation.args, argument), isText)) {
      problems.push(`${label}.idArguments names "${argument}", which is not a string validator in ${label}.args`);
    }
    const maybePermissions = Option.fromUndefinedOr(permissionsByType.get(resourceType));
    if (Option.isNone(maybePermissions)) {
      problems.push(`${label}.idArguments.${argument} references unknown resourceType "${resourceType}"`);
    } else if (!maybePermissions.value.has(permission)) {
      problems.push(`${label}.idArguments.${argument} requires "${permission}", which is not in resourceTypes.${resourceType}.permissions`);
    }
    serialized.push({ argument, resourceType, permission });
  }
  return serialized;
};

const validateSetupResourceArguments = (
  input: Checked & { readonly rawArguments: unknown },
): { readonly resourceArguments: ReadonlyArray<SerializedResourceArgument>; readonly names: ReadonlySet<string> } => {
  const { label, problems, rawArguments } = input;
  const names = new Set<string>();
  const resourceArguments: Array<SerializedResourceArgument> = [];
  if (!Array.isArray(rawArguments)) {
    problems.push(`${label}.resourceArguments must be an array of SetupResourceArgument objects`);
    return { resourceArguments, names };
  }
  const items: ReadonlyArray<unknown> = rawArguments;
  for (const [index, entry] of items.entries()) {
    const entryLabel = `${label}.resourceArguments[${index}]`;
    if (!Predicate.isObject(entry)) {
      problems.push(`${entryLabel} must be an object with argument, provider, resourceType, and optional`);
      continue;
    }
    const maybeArgument = Option.filter(Record.get(entry, "argument"), (value): value is string => typeof value === "string");
    const maybeProviderField = Record.get(entry, "provider");
    const maybeProvider = Option.filter(maybeProviderField, (value): value is string => typeof value === "string");
    const maybeResourceType = Option.filter(Record.get(entry, "resourceType"), (value): value is string => typeof value === "string");
    const maybeOptional = Option.filter(Record.get(entry, "optional"), (value): value is boolean => typeof value === "boolean");

    let entryValid = true;
    if (Option.isNone(maybeArgument)) {
      problems.push(`${entryLabel}.argument must be a string`);
      entryValid = false;
    } else {
      const maybeNameError = argumentNameError(maybeArgument.value);
      if (Option.isSome(maybeNameError)) {
        problems.push(`${entryLabel}.argument (${JSON.stringify(maybeArgument.value)}) ${maybeNameError.value}`);
        entryValid = false;
      } else if (RESERVED_OPERATION_ARGUMENTS.some((reserved) => reserved === maybeArgument.value)) {
        problems.push(`${entryLabel}.argument collides with reserved call argument "${maybeArgument.value}"`);
        entryValid = false;
      } else if (names.has(maybeArgument.value)) {
        problems.push(`${label}.resourceArguments declares "${maybeArgument.value}" more than once`);
        entryValid = false;
      } else {
        names.add(maybeArgument.value);
      }
    }

    if (Option.isNone(maybeProvider) || !KIND_PATTERN.test(maybeProvider.value)) {
      const shown = Option.match(maybeProviderField, { onNone: () => "missing", onSome: (value) => JSON.stringify(value) });
      problems.push(`${entryLabel}.provider (${shown}) must be a lowercase kebab-case resource provider kind (e.g. "git-host")`);
      entryValid = false;
    }

    if (Option.isNone(maybeResourceType)) {
      problems.push(`${entryLabel}.resourceType must be a string`);
      entryValid = false;
    } else {
      const maybeTypeError = resourceTypeNameError(maybeResourceType.value);
      if (Option.isSome(maybeTypeError)) {
        problems.push(`${entryLabel}.resourceType (${JSON.stringify(maybeResourceType.value)}) ${maybeTypeError.value}`);
        entryValid = false;
      }
    }

    if (Option.isNone(maybeOptional)) {
      problems.push(`${entryLabel}.optional must be a boolean`);
      entryValid = false;
    }

    if (entryValid && Option.isSome(maybeArgument) && Option.isSome(maybeProvider) && Option.isSome(maybeResourceType) && Option.isSome(maybeOptional)) {
      resourceArguments.push({
        argument: maybeArgument.value,
        provider: maybeProvider.value,
        resourceType: maybeResourceType.value,
        optional: maybeOptional.value,
      });
    }
  }
  return { resourceArguments, names };
};

const OPERATION_FIELDS = [
  ...Object.keys({ args: true, returns: true, requires: true, authorizeOn: true, idArguments: true } satisfies Record<
    keyof Pick<OperationDefinition, "args" | "returns" | "requires" | "authorizeOn" | "idArguments">,
    true
  >),
  "execution",
  "watchable",
] as const;
const SETUP_FIELDS = Object.keys({ requires: true, authorizeOn: true, resourceArguments: true, args: true, returns: true } satisfies Record<
  keyof SetupDefinition,
  true
>);
const EVENT_FIELDS = Object.keys({ description: true, payload: true } satisfies Record<keyof EventDefinition, true>);

/**
 * Refuses a field the definition doesn't have. An old name or a typo compiles beside the defaults a definition spreads, and
 * would leave the default in place: `authorizeAt: "createdIn"` would still be authorized on a resource.
 */
const refuseUnknownFields = (input: Checked & { readonly definition: object; readonly fields: ReadonlyArray<string> }): void => {
  const { label, problems, definition, fields } = input;
  for (const name of Object.keys(definition).filter((each) => !fields.includes(each))) {
    problems.push(`${label}.${name} is no field of a definition, which has ${fields.join(", ")}`);
  }
};

const validateSetup = (
  input: Checked & {
    readonly rawSetup: unknown;
    readonly maybePermissions: Option.Option<{ readonly list: ReadonlyArray<string>; readonly ownerLabel: string }>;
  },
): Option.Option<SerializedSetup> => {
  const { label, problems, rawSetup, maybePermissions } = input;
  if (!Predicate.isObject(rawSetup)) {
    problems.push(`${label} must be a SetupDefinition object`);
    return Option.none();
  }
  refuseUnknownFields({ label, problems, definition: rawSetup, fields: SETUP_FIELDS });

  const maybeRequiresField = Record.get(rawSetup, "requires");
  const maybeRequires = Option.filter(maybeRequiresField, (value): value is string => typeof value === "string" && value.length > 0);
  const isPermitted =
    Option.isSome(maybeRequires) && Option.match(maybePermissions, { onNone: () => true, onSome: ({ list }) => list.includes(maybeRequires.value) });
  if (Option.isNone(maybeRequires)) {
    problems.push(`${label}.requires must be a non-empty permission name`);
  } else if (!isPermitted && Option.isSome(maybePermissions)) {
    const { list, ownerLabel } = maybePermissions.value;
    problems.push(`${label}.requires names ${JSON.stringify(maybeRequires.value)}, which is not in ${ownerLabel}.permissions (${list.join(", ")})`);
  }

  const maybeAuthorizeOnField = Record.get(rawSetup, "authorizeOn");
  const maybeAuthorizeOn = Option.filter(maybeAuthorizeOnField, (value): value is "resource" | "createdIn" => value === "resource" || value === "createdIn");
  if (Option.isNone(maybeAuthorizeOn)) {
    problems.push(`${label}.authorizeOn must be "resource" or "createdIn"`);
  }

  const maybeRawResourceArgs = Record.get(rawSetup, "resourceArguments");
  const { resourceArguments, names: resourceArgNames } = validateSetupResourceArguments({
    label,
    problems,
    rawArguments: Option.getOrElse(maybeRawResourceArgs, () => "missing"),
  });

  const maybeRawArgs = Record.get(rawSetup, "args");
  const serializeSetupArgs = (): Option.Option<SerializedSetup["args"]> => {
    if (Option.isNone(maybeRawArgs) || !Predicate.isObject(maybeRawArgs.value)) {
      problems.push(`${label}.args must be a record of Convex validators`);
      return Option.none();
    }
    const rawArgs = maybeRawArgs.value;
    const effectiveAuthorizeOn = Option.getOrElse(maybeAuthorizeOn, () => "resource" as const);
    for (const argument of Object.keys(rawArgs)) {
      const maybeNameError = argumentNameError(argument);
      if (Option.isSome(maybeNameError)) {
        problems.push(`${label}.args.${argument} ${maybeNameError.value}`);
        continue;
      }
      if (resourceArgNames.has(argument)) {
        problems.push(`${label}.args.${argument} collides with ${label}.resourceArguments.${argument}`);
        continue;
      }
      if (isReservedArgument(argument, { authorizeOn: effectiveAuthorizeOn })) {
        problems.push(`${label}.args.${argument} collides with reserved call argument "${argument}"`);
      }
    }
    return valueOrProblem(serializePropertyValidators(rawArgs, `${label}.args`), problems);
  };
  const maybeArgs = serializeSetupArgs();

  const maybeRawReturns = Record.get(rawSetup, "returns");
  const serializeSetupReturns = (): Option.Option<SerializedValidator> => {
    if (Option.isNone(maybeRawReturns)) {
      problems.push(`${label}.returns is not a Convex validator`);
      return Option.none();
    }
    if (isConvexValidator(maybeRawReturns.value) && maybeRawReturns.value.isOptional === "optional") {
      problems.push(`${label}.returns cannot be an optional Convex validator`);
      return Option.none();
    }
    return valueOrProblem(serializeValidator(maybeRawReturns.value, `${label}.returns`), problems);
  };
  const maybeReturns = serializeSetupReturns();

  if (!isPermitted || Option.isNone(maybeRequires) || Option.isNone(maybeAuthorizeOn)) return Option.none();
  return Option.map(Option.all({ args: maybeArgs, returns: maybeReturns }), ({ args, returns }) => ({
    requires: maybeRequires.value,
    authorizeAt: maybeAuthorizeOn.value === "createdIn" ? Option.some("createdIn") : Option.none(),
    resourceArguments,
    args,
    returns,
  }));
};

/**
 * Validates and serializes a single {@link SetupDefinition} into its decoded {@link SerializedSetup}, for use by
 * `jive-abstract-connector`'s `connection.schema` and manifest builders without duplicating serialization logic.
 */
export const serializeSetup = (setup: SetupDefinition, path = "setup"): Result.Result<SerializedSetup, string> => {
  const problems: Array<string> = [];
  const maybeSerialized = validateSetup({ label: path, problems, rawSetup: setup, maybePermissions: Option.none() });
  if (problems.length > 0 || Option.isNone(maybeSerialized)) {
    return Result.fail(problems.length > 0 ? problems.join("; ") : `${path} could not be serialized`);
  }
  return Result.mapError(
    Schema.decodeUnknownResult(Schema.toType(SerializedSetupSchema))(maybeSerialized.value),
    (error) => `${path} failed schema validation: ${error.message}`,
  );
};

const validateEvent = (
  input: Checked & {
    readonly name: string;
    readonly event: unknown;
  },
): Option.Option<SerializedEvent> => {
  const { label, problems, name, event } = input;
  const maybeNameError = eventNameError(name);
  if (Option.isSome(maybeNameError)) {
    problems.push(`${label} name ${JSON.stringify(name)} ${maybeNameError.value}`);
  }
  if (!Predicate.isObject(event)) {
    problems.push(`${label} must be an EventDefinition object`);
    return Option.none();
  }
  refuseUnknownFields({ label, problems, definition: event, fields: EVENT_FIELDS });

  const maybeRawDescription = Record.get(event, "description");
  const maybeDescription = Option.filter(maybeRawDescription, (value): value is string => isNonBlank(value));
  if (Option.isNone(maybeDescription)) {
    problems.push(`${label}.description must be a non-empty string`);
  }

  const maybeRawPayload = Record.get(event, "payload");
  const serializePayload = (): Option.Option<SerializedValidator> => {
    if (Option.isSome(maybeRawPayload) && isRequiredObjectValidator(maybeRawPayload.value)) {
      return valueOrProblem(serializeValidator(maybeRawPayload.value, `${label}.payload`), problems);
    }
    problems.push(`${label}.payload must be a required Convex v.object(...) validator`);
    return Option.none();
  };
  const maybePayload = serializePayload();

  if (Option.isSome(maybeNameError)) return Option.none();
  return Option.map(Option.all({ description: maybeDescription, payload: maybePayload }), ({ description, payload }) => ({
    name,
    description,
    payload,
  }));
};

/**
 * Validates and serializes a single {@link EventDefinition} into its decoded {@link SerializedEvent}, for use by
 * `jive-abstract-connector`'s `connection.schema` and manifest builders without duplicating serialization logic.
 */
export const serializeEvent = (name: string, event: EventDefinition, path = `events.${name}`): Result.Result<SerializedEvent, string> => {
  const problems: Array<string> = [];
  const maybeSerialized = validateEvent({ label: path, problems, name, event });
  if (problems.length > 0 || Option.isNone(maybeSerialized)) {
    return Result.fail(problems.length > 0 ? problems.join("; ") : `${path} could not be serialized`);
  }
  return Result.mapError(
    Schema.decodeUnknownResult(Schema.toType(SerializedEventSchema))(maybeSerialized.value),
    (error) => `${path} failed schema validation: ${error.message}`,
  );
};

/**
 * Validates and serializes a resource type's `events` map into a list of {@link SerializedEvent} entries, for use by
 * `jive-abstract-connector`'s `connection.schema` and manifest builders.
 */
export const serializeEvents = (events: Readonly<Record<string, EventDefinition>>, path = "events"): Result.Result<ReadonlyArray<SerializedEvent>, string> =>
  Result.all(Object.entries(events).map(([name, event]) => serializeEvent(name, event, `${path}.${name}`)));

const validateOperation = (
  input: Checked & {
    readonly typeLabel: string;
    readonly name: string;
    readonly operation: OperationDefinition;
    readonly permissions: ReadonlyArray<string>;
    readonly permissionsByType: PermissionsByType;
  },
): Option.Option<SerializedOperation> => {
  const { label, problems, typeLabel, name, operation, permissions, permissionsByType } = input;
  const maybeReserved = reservedOperationError({ name, typeLabel });
  if (Option.isSome(maybeReserved)) {
    problems.push(`${label} ${maybeReserved.value}`);
    return Option.none();
  }
  if (!isValidIdentifier(name)) {
    problems.push(`${label} name ${JSON.stringify(name)} must be a valid non-reserved JavaScript identifier`);
  }
  if (!Predicate.isObject(operation)) {
    problems.push(`${label} must be an OperationDefinition object`);
    return Option.none();
  }
  refuseUnknownFields({ label, problems, definition: operation, fields: OPERATION_FIELDS });

  const isPermitted = permissions.includes(operation.requires);
  if (!isPermitted) {
    problems.push(`${label}.requires names ${JSON.stringify(operation.requires)}, which is not in ${typeLabel}.permissions (${permissions.join(", ")})`);
  }
  if (operation.authorizeOn !== "resource" && operation.authorizeOn !== "createdIn") {
    problems.push(`${label}.authorizeOn must be "resource" or "createdIn"`);
  }

  const maybeRawExecution = Record.get(operation, "execution");
  const isExecution = (value: unknown): value is OperationExecution => value === "action" || value === "mutation" || value === "query";
  let effectiveExecution: OperationExecution = "action";
  if (Option.isSome(maybeRawExecution)) {
    if (isExecution(maybeRawExecution.value)) {
      effectiveExecution = maybeRawExecution.value;
    } else {
      problems.push(`${label}.execution must be "action", "mutation", or "query"`);
    }
  }

  const maybeRawWatchable = Record.get(operation, "watchable");
  let watchable = false;
  if (Option.isSome(maybeRawWatchable)) {
    if (typeof maybeRawWatchable.value !== "boolean") {
      problems.push(`${label}.watchable must be a boolean`);
    } else if (effectiveExecution !== "query") {
      problems.push(`${label}.watchable is only allowed when ${label}.execution is "query"`);
    } else {
      watchable = maybeRawWatchable.value;
    }
  }

  const serializeArgs = (): Option.Option<SerializedOperation["args"]> => {
    if (!Predicate.isObject(operation.args)) {
      problems.push(`${label}.args must be a record of Convex validators`);
      return Option.none();
    }
    for (const argument of Object.keys(operation.args).filter((each) => isReservedArgument(each, operation))) {
      problems.push(`${label}.args.${argument} collides with reserved call argument "${argument}"`);
    }
    return valueOrProblem(serializePropertyValidators(operation.args, `${label}.args`), problems);
  };
  const maybeArgs = serializeArgs();
  const maybeReturns = valueOrProblem(serializeValidator(operation.returns, `${label}.returns`), problems);
  const idArguments = validateIdArguments({ label, problems, operation, permissionsByType });
  if (!isPermitted) return Option.none();
  return Option.map(Option.all({ args: maybeArgs, returns: maybeReturns }), (validators) => ({
    name,
    requires: operation.requires,
    authorizeAt: operation.authorizeOn === "createdIn" ? Option.some("createdIn") : Option.none(),
    execution: effectiveExecution === "action" ? Option.none() : Option.some(effectiveExecution),
    watchable: watchable ? Option.some(true) : Option.none(),
    idArguments,
    ...validators,
  }));
};

const validateResourceType = (
  input: Checked & {
    readonly kind: string;
    readonly typeName: string;
    readonly type: ResourceTypeDefinition;
    readonly moduleOwners: Map<string, string>;
    readonly permissionsByType: PermissionsByType;
  },
): Option.Option<SerializedResourceType> => {
  const { label, problems, kind, typeName, type, moduleOwners, permissionsByType } = input;
  problems.push(...Option.toArray(resourceTypeNameError(typeName)).map((problem) => `${label} key ${JSON.stringify(typeName)} ${problem}`));
  if (!Predicate.isObject(type)) {
    problems.push(`${label} must be a ResourceTypeDefinition object`);
    return Option.none();
  }
  if (Record.has(type, "cli") || Record.has(type, "cliName")) problems.push(`${label} must not declare generated CLI names`);
  validateModule({ label, problems, typeName, module: type.module, moduleOwners });
  if (!isNonBlank(type.label)) problems.push(`${label}.label must be a non-empty string`);
  if (!isNonBlank(type.description)) problems.push(`${label}.description must be a non-empty string`);

  const serializeShape = (name: "spec" | "resource" | "changes" | "parent"): Option.Option<SerializedValidator> => {
    if (isRequiredObjectValidator(type[name])) return valueOrProblem(serializeValidator(type[name], `${label}.${name}`), problems);
    problems.push(`${label}.${name} must be a required Convex v.object(...) validator`);
    return Option.none();
  };
  const maybeShapes = Option.all({
    spec: serializeShape("spec"),
    resource: serializeShape("resource"),
    changes: serializeShape("changes"),
    parent: serializeShape("parent"),
  });

  const maybeIdMetadata = validateIdFormat({ format: type.id, label: `${label}.id`, problems });
  if (Predicate.isObject(type.createdIn)) {
    validatePlace({ label: `${label}.createdIn`, problems, place: type.createdIn, typeId: type.id });
  } else {
    problems.push(`${label}.createdIn must be an object with id, readId, and write`);
  }
  if (Predicate.isObject(type.listedIn)) {
    validatePlace({ label: `${label}.listedIn`, problems, place: type.listedIn, typeId: type.id });
  } else if (type.listedIn !== "everything") {
    problems.push(`${label}.listedIn must be "everything" or an object with id, readId, and write`);
  }
  if (typeof type.idAfterChanges !== "function") problems.push(`${label}.idAfterChanges must be a function`);

  const permissions = validatePermissions({ label, problems, permissions: type.permissions });
  const maybeRequires = validateRequires({ label, problems, requires: type.requires, permissions });
  validatePinnedPermissions({ label, problems, maybePinned: Record.get(type, "pinnedPermissions"), permissions });
  const maybePermissionCapabilities = validatePermissionCapabilities({
    label,
    problems,
    maybeCapabilities: Record.get(type, "permissionCapabilities"),
    permissions,
  });

  const validateTypeSetup = (): Option.Option<SerializedSetup> => {
    const maybeRawSetupField = Record.get(type, "setup");
    if (Option.isNone(maybeRawSetupField)) return Option.none();
    if (!Option.isOption(maybeRawSetupField.value)) {
      problems.push(`${label}.setup must be an Option<SetupDefinition> (use defineResourceType or Option.some/Option.none)`);
      return Option.none();
    }
    return Option.flatMap(maybeRawSetupField.value, (rawSetup) =>
      validateSetup({ label: `${label}.setup`, problems, rawSetup, maybePermissions: Option.some({ list: permissions, ownerLabel: label }) }),
    );
  };
  const maybeSetup = validateTypeSetup();

  if (!Predicate.isObject(type.operations)) problems.push(`${label}.operations must be a record of OperationDefinition objects`);
  const definitions = Predicate.isObject(type.operations) ? Object.entries(type.operations) : [];
  const operations = Arr.getSomes(
    definitions.map(([name, operation]) =>
      validateOperation({ label: `${label}.operations.${name}`, problems, typeLabel: label, name, operation, permissions, permissionsByType }),
    ),
  );

  const validateTypeEvents = (): Option.Option<ReadonlyArray<SerializedEvent>> => {
    const maybeRawEventsField = Record.get(type, "events");
    if (Option.isNone(maybeRawEventsField)) return Option.none();
    if (!Predicate.isObject(maybeRawEventsField.value)) {
      problems.push(`${label}.events must be a record of EventDefinition objects`);
      return Option.none();
    }
    const eventEntries = Object.entries<unknown>(maybeRawEventsField.value);
    if (eventEntries.length === 0) return Option.none();
    const serialized = Arr.getSomes(eventEntries.map(([name, event]) => validateEvent({ label: `${label}.events.${name}`, problems, name, event })));
    return serialized.length > 0 ? Option.some(serialized) : Option.none();
  };
  const maybeEvents = validateTypeEvents();

  return Option.map(Option.all({ shapes: maybeShapes, requires: maybeRequires }), ({ shapes, requires }) => {
    const resource = {
      name: typeName,
      module: type.module,
      label: type.label,
      description: type.description,
      permissions,
      permissionCapabilities: maybePermissionCapabilities,
      requires,
      ...shapes,
      idParts: Option.map(maybeIdMetadata, ({ parts }) => parts.map(({ name }) => name)),
      setup: maybeSetup,
      operations,
      events: maybeEvents,
    };
    const actions = actionInputs({ kind, type: resource });
    for (const action of actions) {
      if (!isStrictCamelCase(action.name) || UNSAFE_PROPERTY_NAMES.has(action.name)) {
        problems.push(`${label}.operations.${action.name} must use a safe strict camelCase name`);
      }
      for (const argument of argumentNames(action)) {
        if (!isStrictCamelCase(argument) || UNSAFE_PROPERTY_NAMES.has(argument)) {
          problems.push(`${label} action "${action.name}" argument ${JSON.stringify(argument)} must use a safe strict camelCase name`);
        }
      }
    }
    return { ...resource, cli: cliNames({ name: typeName, actions }) };
  });
};

/**
 * Validates a `ResourceProviderDefinition` against the package's name/kind contract and every structural,
 * permission, operation, validator, and ID-safety rule. Returns either its `ResourceProviderManifest`, which
 * `ResourceProviderManifestSchema` encodes to what is published, or a list of every contract violation found.
 */
export const validateResourceProvider = (input: {
  readonly provider: ResourceProviderDefinition;
  readonly exportName: string;
  readonly packageName: string;
  readonly maybeConfiguredKind: Option.Option<string>;
}): Result.Result<ResourceProviderManifest, ReadonlyArray<string>> => {
  const { provider, exportName, packageName, maybeConfiguredKind } = input;
  const problems: Array<string> = [];

  if (!isValidIdentifier(exportName)) {
    problems.push(`provider export name ${JSON.stringify(exportName)} must be a valid non-reserved JavaScript identifier`);
  }
  if (!KIND_PATTERN.test(provider.kind)) {
    problems.push(`provider.kind ${JSON.stringify(provider.kind)} must be lowercase kebab-case (e.g. "observability" or "object-store")`);
  }
  const expectedKind = expectedKindForPackageName({ packageName, maybeConfiguredKind });
  if (Result.isFailure(expectedKind)) {
    problems.push(expectedKind.failure);
  } else if (provider.kind !== expectedKind.success) {
    problems.push(`provider.kind is "${provider.kind}", but package "${packageName}" requires kind "${expectedKind.success}"`);
  }

  const types = Object.entries(provider.resourceTypes);
  for (const [name] of types) {
    if (provider.kind === LEGACY_INFERENCE.kind && name === LEGACY_INFERENCE.name) continue;
    if (!isStrictCamelCase(name)) problems.push(`resourceTypes.${name} must use strict camelCase`);
  }
  if (types.length === 0) {
    problems.push(`provider "${provider.kind}" must declare at least one resource type in resourceTypes`);
  }
  // Read before any type is checked, so that one type's `idArguments` can name a permission of another after it.
  const permissionsByType: PermissionsByType = new Map(
    types.flatMap(([typeName, type]) =>
      Predicate.isObject(type) && isList(type.permissions) ? [[typeName, new Set(type.permissions.filter(isNonBlank))] as const] : [],
    ),
  );
  const moduleOwners = new Map<string, string>();
  const resourceTypes = Arr.getSomes(
    types.map(([typeName, type]) =>
      validateResourceType({ label: `resourceTypes.${typeName}`, problems, kind: provider.kind, typeName, type, moduleOwners, permissionsByType }),
    ),
  );
  if (problems.length > 0) return Result.fail(problems);

  return Result.mapError(
    Schema.decodeUnknownResult(Schema.toType(ResourceProviderManifestSchema))({ kind: provider.kind, exportName, resourceTypes }),
    (error) => [`serialized jive.resourceProvider manifest failed schema validation: ${error.message}`],
  );
};

const isStrictSupersetOf = (supersetKeys: ReadonlySet<string>, subsetKeys: ReadonlySet<string>): boolean => {
  if (supersetKeys.size <= subsetKeys.size) return false;
  for (const key of subsetKeys) {
    if (!supersetKeys.has(key)) return false;
  }
  return true;
};

/**
 * Discovers exported `ResourceProviderDefinition` values from a built provider's module namespace, validates every
 * discovered export against the full contract, and returns the serialized `ResourceProviderManifest`.
 *
 * Packages normally export a single provider. Multiple exports are also accepted when every export passes contract
 * validation (sharing the package's required `kind`) and there is a unique strict-superset export whose
 * `resourceTypes` keys strictly include every other export's keys and whose overlapping serialized resource types
 * match identically. In that case the superset export's manifest is returned.
 */
export const extractResourceProviderManifest = (input: {
  readonly packageName: string;
  readonly maybeConfiguredKind: Option.Option<string>;
  readonly entry: Readonly<Record<string, unknown>>;
}): Result.Result<ResourceProviderManifest, ReadonlyArray<string>> => {
  const { packageName, maybeConfiguredKind, entry } = input;
  const candidates = Object.entries(entry)
    .flatMap(([exportName, value]) => (isResourceProviderDefinition(value) ? [{ exportName, provider: value }] : []))
    .sort((a, b) => a.exportName.localeCompare(b.exportName));
  const validate = (candidate: (typeof candidates)[number]) => validateResourceProvider({ ...candidate, packageName, maybeConfiguredKind });

  if (!Arr.isArrayNonEmpty(candidates)) {
    return Result.fail([`The main entry exports no ResourceProviderDefinition: export your provider (created with defineResourceProvider) from src/index.ts`]);
  }
  if (candidates.length === 1) return validate(candidates[0]);

  const validatedManifests: Array<{
    readonly manifest: ResourceProviderManifest;
    readonly typesByName: ReadonlyMap<string, SerializedResourceType>;
    readonly keys: ReadonlySet<string>;
  }> = [];
  const validationErrors: Array<string> = [];

  for (const candidate of candidates) {
    const validated = validate(candidate);
    if (Result.isFailure(validated)) {
      validationErrors.push(...validated.failure.map((problem) => `export "${candidate.exportName}": ${problem}`));
    } else {
      const typesByName = new Map(validated.success.resourceTypes.map((resourceType) => [resourceType.name, resourceType]));
      validatedManifests.push({ manifest: validated.success, typesByName, keys: new Set(typesByName.keys()) });
    }
  }

  if (validationErrors.length > 0) {
    return Result.fail(validationErrors);
  }

  const maybeSuperset = Arr.findFirst(validatedManifests, (candidate) =>
    validatedManifests.every((other) => other === candidate || isStrictSupersetOf(candidate.keys, other.keys)),
  );

  if (Option.isNone(maybeSuperset)) {
    const summary = validatedManifests.map(({ manifest, keys }) => `${manifest.exportName} (${[...keys].sort().join(", ")})`).join(", ");
    const allKeys = new Set(validatedManifests.flatMap(({ keys }) => [...keys]));
    const maxSize = Math.max(...validatedManifests.map(({ keys }) => keys.size));
    const largest = validatedManifests.filter(({ keys }) => keys.size === maxSize);

    if (largest.length > 1 && largest.every(({ keys }) => keys.size === allKeys.size)) {
      const largestNames = largest.map(({ manifest }) => manifest.exportName).join(", ");
      const sharedKeys = [...allKeys].sort().join(", ");
      return Result.fail([
        `The main entry exports multiple ResourceProviderDefinition values (${summary}) with identical largest resourceTypes keys (${largestNames} all declare [${sharedKeys}]): export a single provider or a unique strict-superset variant`,
      ]);
    }

    return Result.fail([
      `The main entry exports multiple ResourceProviderDefinition values (${summary}) with no unique strict superset covering all resourceTypes (${[...allKeys].sort().join(", ")}): export a single provider or a unique strict-superset variant`,
    ]);
  }

  const superset = maybeSuperset.value;
  const conflicts: Array<string> = [];
  for (const other of validatedManifests) {
    if (other === superset) continue;
    for (const resourceType of other.manifest.resourceTypes) {
      const maybeSupersetType = Option.fromUndefinedOr(superset.typesByName.get(resourceType.name));
      if (!Option.exists(maybeSupersetType, (supersetType) => Equal.equals(supersetType, resourceType))) {
        conflicts.push(
          `The main entry exports multiple ResourceProviderDefinition values, but resourceTypes.${resourceType.name} in "${other.manifest.exportName}" conflicts with superset export "${superset.manifest.exportName}"`,
        );
      }
    }
  }

  if (conflicts.length > 0) {
    return Result.fail(conflicts);
  }

  return Result.succeed(superset.manifest);
};
