import { Array as Arr, Equal, Option, Predicate, Record, Result, Schema } from "effect";
import { getSegmentedIdMetadata, isSafeId, matchesWhole, type IdFormat, type ParsedId, type SegmentedIdMetadata } from "./ids";
import type { OperationDefinition, ResourceProviderDefinition, ResourceTypeDefinition } from "./provider";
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

/** Arguments every connector call reserves; custom operations may not declare them (`spec` allowed with `authorizeAt: "createdIn"`). */
export const RESERVED_OPERATION_ARGUMENTS = [
  "id",
  "parts",
  "connection",
  "caller",
  "token",
  "ctx",
  "immutableIds",
  "spec",
  "changes",
  "parent",
] as const;

const KIND_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const IDENTIFIER_PATTERN = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const SCOPED_PACKAGE_PATTERN = /^@[^/]+\/.+$/;
const SCOPED_PROVIDER_SUFFIX_PREFIX = "resource-provider-";

const JS_RESERVED_WORDS = new Set([
  "await", "break", "case", "catch", "class", "const", "continue", "debugger", "default", "delete",
  "do", "else", "enum", "export", "extends", "false", "finally", "for", "function", "if", "implements",
  "import", "in", "instanceof", "interface", "let", "new", "null", "package", "private", "protected",
  "public", "return", "static", "super", "switch", "this", "throw", "true", "try", "typeof", "var",
  "void", "while", "with", "yield",
]);

const RESERVED_MODULE_NAMES = new Set(["connection"]);
const UNSAFE_PROPERTY_NAMES = new Set(["__proto__", "constructor", "prototype"]);

const resourceTypeNameError = (value: string): Option.Option<string> => {
  if (!IDENTIFIER_PATTERN.test(value)) return Option.some(`must be a valid property-key identifier matching ${IDENTIFIER_PATTERN.source}`);
  return UNSAFE_PROPERTY_NAMES.has(value) ? Option.some("cannot be a reserved Object property name") : Option.none();
};

export const KindSchema = Schema.String.check(Schema.isPattern(KIND_PATTERN)).annotate({
  description: 'A resource provider kind in lowercase kebab-case, e.g. "observability" or "object-store".',
});

export const IdentifierSchema = Schema.String.check(
  Schema.isPattern(IDENTIFIER_PATTERN),
  Schema.makeFilter((value: string) =>
    JS_RESERVED_WORDS.has(value) ? `"${value}" is a reserved JavaScript keyword` : true,
  ),
);

export const ResourceTypeNameSchema = Schema.String.check(
  Schema.isPattern(IDENTIFIER_PATTERN),
  Schema.makeFilter((value: string) =>
    UNSAFE_PROPERTY_NAMES.has(value) ? `"${value}" is a reserved Object property name` : true,
  ),
).annotate({
  description: 'A resource type name matching JavaScript property-key identifier syntax (e.g. "package" or "monitor"); reserved JavaScript keywords are allowed, while Object prototype property names ("__proto__", "constructor", "prototype") are rejected.',
});

export const SerializedIdArgumentSchema = Schema.Struct({
  argument: Schema.NonEmptyString,
  resourceType: Schema.NonEmptyString,
  permission: Schema.NonEmptyString,
});
export type SerializedIdArgument = typeof SerializedIdArgumentSchema.Type;

export const SerializedOperationSchema = Schema.Struct({
  name: IdentifierSchema,
  requires: Schema.NonEmptyString,
  /** Set for an operation whose definition says `authorizeOn: "createdIn"`. */
  authorizeAt: Schema.OptionFromOptionalKey(Schema.Literal("createdIn")),
  idArguments: Schema.Array(SerializedIdArgumentSchema),
  args: Schema.Record(Schema.String, SerializedObjectFieldSchema),
  returns: SerializedValidatorSchema,
});
export type SerializedOperation = typeof SerializedOperationSchema.Type;

export const SerializedResourceTypeSchema = Schema.Struct({
  name: ResourceTypeNameSchema,
  module: IdentifierSchema,
  label: Schema.NonEmptyString,
  description: Schema.NonEmptyString,
  permissions: Schema.Array(Schema.NonEmptyString),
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
  operations: Schema.Array(SerializedOperationSchema),
});
export type SerializedResourceType = typeof SerializedResourceTypeSchema.Type;

/** The `jive.resourceProvider` metadata written into a resource provider's published package.json. */
export const ResourceProviderManifestSchema = Schema.Struct({
  kind: KindSchema,
  exportName: IdentifierSchema,
  resourceTypes: Schema.Array(SerializedResourceTypeSchema),
});
export type ResourceProviderManifest = typeof ResourceProviderManifestSchema.Type;

const isValidIdentifier = (value: string): boolean => IDENTIFIER_PATTERN.test(value) && !JS_RESERVED_WORDS.has(value);

const isNonBlank = (value: unknown): boolean => typeof value === "string" && value.trim().length > 0;

/** Whether a built provider really holds a list where its type says so. `Array.isArray` itself would make its items `any`. */
const isList = (value: unknown): boolean => Array.isArray(value);

/** Checks whether a value is a valid resource type key (property-key identifier, excluding Object prototype keys). */
export const isValidResourceTypeName = (value: unknown): value is string => typeof value === "string" && Option.isNone(resourceTypeNameError(value));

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

const UNSAFE_SINGLE_SEGMENTS = [
  "",
  ".",
  "..",
  "*",
  "a*b",
  "a\\b",
  "a?b",
  "a#b",
  "a%20b",
  "a b",
  "a\nb",
  "a\tb",
  "a\x00b",
  "héllo",
  "a/b",
] as const;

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

/** Checks a `segmentedId` format on an id made of valid samples: each unsafe text in place of one part, then a round trip. */
const checkSegmentedId = (input: Checked & { readonly format: IdFormat; readonly metadata: SegmentedIdMetadata }): void => {
  const { format, metadata, label, problems } = input;
  const maybeSamples = Option.all(metadata.parts.map(({ name, allowed }) => Option.map(findSampleForRegex(allowed), (text) => ({ name, text }))));
  if (Option.isNone(maybeSamples)) return;
  const samples = maybeSamples.value;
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

const isReservedArgument = (argument: string, { authorizeOn }: OperationDefinition): boolean =>
  RESERVED_OPERATION_ARGUMENTS.some((reserved) => reserved === argument) && !(argument === "spec" && authorizeOn === "createdIn");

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
  if (STANDARD_CRUD_ACTIONS.some((action) => action === name)) {
    problems.push(`${label} collides with standard CRUD action "${name}"`);
    return Option.none();
  }
  if (!isValidIdentifier(name)) {
    problems.push(`${label} name ${JSON.stringify(name)} must be a valid non-reserved JavaScript identifier`);
  }
  if (!Predicate.isObject(operation)) {
    problems.push(`${label} must be an OperationDefinition object`);
    return Option.none();
  }

  const isPermitted = permissions.includes(operation.requires);
  if (!isPermitted) {
    problems.push(`${label}.requires names ${JSON.stringify(operation.requires)}, which is not in ${typeLabel}.permissions (${permissions.join(", ")})`);
  }
  if (operation.authorizeOn !== "resource" && operation.authorizeOn !== "createdIn") {
    problems.push(`${label}.authorizeOn must be "resource" or "createdIn"`);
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
    idArguments,
    ...validators,
  }));
};

const validateResourceType = (
  input: Checked & {
    readonly typeName: string;
    readonly type: ResourceTypeDefinition;
    readonly moduleOwners: Map<string, string>;
    readonly permissionsByType: PermissionsByType;
  },
): Option.Option<SerializedResourceType> => {
  const { label, problems, typeName, type, moduleOwners, permissionsByType } = input;
  problems.push(...Option.toArray(resourceTypeNameError(typeName)).map((problem) => `${label} key ${JSON.stringify(typeName)} ${problem}`));
  if (!Predicate.isObject(type)) {
    problems.push(`${label} must be a ResourceTypeDefinition object`);
    return Option.none();
  }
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

  if (!Predicate.isObject(type.operations)) problems.push(`${label}.operations must be a record of OperationDefinition objects`);
  const definitions = Predicate.isObject(type.operations) ? Object.entries(type.operations) : [];
  const operations = Arr.getSomes(
    definitions.map(([name, operation]) =>
      validateOperation({ label: `${label}.operations.${name}`, problems, typeLabel: label, name, operation, permissions, permissionsByType }),
    ),
  );

  return Option.map(Option.all({ shapes: maybeShapes, requires: maybeRequires }), ({ shapes, requires }) => ({
    name: typeName,
    module: type.module,
    label: type.label,
    description: type.description,
    permissions,
    requires,
    ...shapes,
    idParts: Option.map(maybeIdMetadata, ({ parts }) => parts.map(({ name }) => name)),
    operations,
  }));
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
      validateResourceType({ label: `resourceTypes.${typeName}`, problems, typeName, type, moduleOwners, permissionsByType }),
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
    return Result.fail([
      `The main entry exports no ResourceProviderDefinition: export your provider (created with defineResourceProvider) from src/index.ts`,
    ]);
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
    const summary = validatedManifests
      .map(({ manifest, keys }) => `${manifest.exportName} (${[...keys].sort().join(", ")})`)
      .join(", ");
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
