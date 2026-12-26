import { Result, Schema } from "effect";
import { isSafeId, readSegmentedIdMetadata, type IdFormat, type ParsedId, type SegmentedIdMetadata } from "./ids";
import type { OperationDefinition, ResourceProviderDefinition, ResourceTypeDefinition } from "./provider";
import {
  isConvexValidator,
  SerializedObjectFieldSchema,
  SerializedValidatorSchema,
  serializePropertyValidators,
  serializeValidator,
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
const SCOPED_PACKAGE_PATTERN = /^@[^/]+\/(.+)$/;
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

const resourceTypeNameError = (value: string): string | undefined => {
  if (!IDENTIFIER_PATTERN.test(value)) {
    return `must be a valid property-key identifier matching ${IDENTIFIER_PATTERN.source}`;
  }
  if (UNSAFE_PROPERTY_NAMES.has(value)) {
    return "cannot be a reserved Object property name";
  }
  return undefined;
};

export const KindSchema = Schema.String.check(Schema.isPattern(KIND_PATTERN)).annotate({
  description: 'A resource provider kind in lowercase kebab-case, e.g. "observability" or "object-store".',
});

export const IdentifierSchema = Schema.String.check(
  Schema.isPattern(IDENTIFIER_PATTERN),
  Schema.makeFilter((value: string) =>
    JS_RESERVED_WORDS.has(value) ? `"${value}" is a reserved JavaScript keyword` : undefined,
  ),
);

export const ResourceTypeNameSchema = Schema.String.check(
  Schema.isPattern(IDENTIFIER_PATTERN),
  Schema.makeFilter((value: string) =>
    UNSAFE_PROPERTY_NAMES.has(value) ? `"${value}" is a reserved Object property name` : undefined,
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
  authorizeAt: Schema.optionalKey(Schema.Literal("createdIn")),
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
  idParts: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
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

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isValidIdentifier = (value: unknown): value is string =>
  typeof value === "string" && IDENTIFIER_PATTERN.test(value) && !JS_RESERVED_WORDS.has(value);

/** Checks whether a value is a valid resource type key (property-key identifier, excluding Object prototype keys). */
export const isValidResourceTypeName = (value: unknown): value is string =>
  typeof value === "string" && resourceTypeNameError(value) === undefined;

/** Checks whether an exported value has the top-level shape of a `ResourceProviderDefinition`. */
export const isResourceProviderDefinition = (value: unknown): value is ResourceProviderDefinition =>
  isRecord(value)
  && typeof value["kind"] === "string"
  && isRecord(value["resourceTypes"]);

/**
 * Resolves the required `provider.kind` for a resource provider package name.
 *
 * - Ecosystem packages must be named `jive-resource-provider-<kind>`, and `provider.kind` must equal `<kind>`.
 * - Org-scoped packages (`@<org>/...`) either match `@<org>/resource-provider-<kind>` or declare `jive.provider.kind`.
 */
export const expectedKindForPackageName = (input: {
  readonly packageName: string;
  readonly configuredKind?: string | undefined;
}): Result.Result<string, string> => {
  const { packageName, configuredKind } = input;
  if (configuredKind !== undefined && !KIND_PATTERN.test(configuredKind)) {
    return Result.fail(`configured provider kind ${JSON.stringify(configuredKind)} must be lowercase kebab-case (e.g. "observability" or "object-store")`);
  }

  const scopedMatch = SCOPED_PACKAGE_PATTERN.exec(packageName);
  if (scopedMatch !== null) {
    const unscoped = scopedMatch[1]!;
    if (configuredKind !== undefined) {
      return Result.succeed(configuredKind);
    }
    if (unscoped.startsWith(SCOPED_PROVIDER_SUFFIX_PREFIX)) {
      const derived = unscoped.slice(SCOPED_PROVIDER_SUFFIX_PREFIX.length);
      if (KIND_PATTERN.test(derived)) return Result.succeed(derived);
    }
    return Result.fail(
      `scoped resource provider package "${packageName}" must be named "@<org>/${SCOPED_PROVIDER_SUFFIX_PREFIX}<kind>"`
      + ` (with lowercase kebab-case <kind>) or configure jive.provider.kind in package.json`,
    );
  }

  if (!packageName.startsWith(RESOURCE_PROVIDER_PACKAGE_PREFIX)) {
    return Result.fail(
      `resource provider package "${packageName}" must be named "${RESOURCE_PROVIDER_PACKAGE_PREFIX}<kind>"`
      + ` (or be org-scoped as "@<org>/${SCOPED_PROVIDER_SUFFIX_PREFIX}<kind>")`,
    );
  }
  const derived = packageName.slice(RESOURCE_PROVIDER_PACKAGE_PREFIX.length);
  if (!KIND_PATTERN.test(derived)) {
    return Result.fail(
      `resource provider package "${packageName}" has invalid kind suffix ${JSON.stringify(derived)}: must be lowercase kebab-case`,
    );
  }
  if (configuredKind !== undefined && configuredKind !== derived) {
    return Result.fail(
      `jive.provider.kind ("${configuredKind}") disagrees with package name "${packageName}" (expected "${derived}")`,
    );
  }
  return Result.succeed(derived);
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

const sameParts = (a: ParsedId, b: ParsedId): boolean => {
  const keys = Object.keys(a.parts);
  return keys.length === Object.keys(b.parts).length && keys.every((key) => a.parts[key] === b.parts[key]);
};

const findSampleForRegex = (pattern: RegExp): string | undefined => {
  for (const candidate of SAMPLE_CANDIDATES) {
    if (pattern.exec(candidate)?.[0] === candidate) return candidate;
  }
  // Probe single printable safe ASCII chars and short repeats to cover narrow single-character/digit patterns.
  for (let code = 0x21; code <= 0x7e; code += 1) {
    const ch = String.fromCharCode(code);
    if (/[\\/%*?#]/.test(ch)) continue;
    for (const candidate of [ch, ch.repeat(2), ch.repeat(3), ch.repeat(4), ch.repeat(8)]) {
      if (pattern.exec(candidate)?.[0] === candidate) return candidate;
    }
  }
  return undefined;
};

const validateIdFormat = (input: {
  readonly format: unknown;
  readonly label: string;
  readonly problems: Array<string>;
}): SegmentedIdMetadata | undefined => {
  const { format, label, problems } = input;
  if (!isRecord(format) || typeof format["parse"] !== "function" || typeof format["ofParts"] !== "function") {
    problems.push(`${label} must be an IdFormat with parse and ofParts functions`);
    return undefined;
  }
  const idFormat = format as unknown as IdFormat<string>;

  for (const raw of UNSAFE_RAW_IDS) {
    let parsed: ParsedId | null;
    try {
      parsed = idFormat.parse(raw);
    } catch (error) {
      problems.push(`${label}.parse(${JSON.stringify(raw)}) threw instead of returning null: ${error instanceof Error ? error.message : String(error)}`);
      continue;
    }
    if (parsed !== null) {
      problems.push(`${label}.parse(${JSON.stringify(raw)}) accepted an unsafe id (returned ${JSON.stringify(parsed.id)})`);
    }
  }

  const metadata = readSegmentedIdMetadata(idFormat);
  if (metadata === undefined) {
    return undefined;
  }

  if (metadata.parts.length === 0) {
    problems.push(`${label} segmentedId must declare at least one part`);
    return metadata;
  }
  const seenParts = new Set<string>();
  for (const part of metadata.parts) {
    if (part.name.length === 0) {
      problems.push(`${label} segmentedId contains an empty part name`);
    }
    if (seenParts.has(part.name)) {
      problems.push(`${label} segmentedId declares duplicate part "${part.name}"`);
    }
    seenParts.add(part.name);
  }
  if (!seenParts.has(metadata.reach)) {
    problems.push(`${label} segmentedId reach "${metadata.reach}" is not one of its parts (${[...seenParts].join(", ")})`);
  }

  // Synthesize a valid sample per part so we can verify both multi-segment unsafe rejection and round-tripping.
  const validParts: Record<string, string> = {};
  let allPartsSampled = true;
  for (const part of metadata.parts) {
    const sample = findSampleForRegex(part.allowed);
    if (sample === undefined) {
      allPartsSampled = false;
      break;
    }
    validParts[part.name] = sample;
  }

  if (allPartsSampled) {
    for (const part of metadata.parts) {
      for (const unsafe of UNSAFE_SINGLE_SEGMENTS) {
        const probeParts = { ...validParts, [part.name]: unsafe };
        const byParts = idFormat.ofParts(probeParts);
        if (byParts !== null) {
          problems.push(`${label}.ofParts accepted unsafe value ${JSON.stringify(unsafe)} for part "${part.name}"`);
        }
        if (!unsafe.includes("/")) {
          const probeRaw = metadata.parts.map(({ name }) => probeParts[name]!).join("/");
          const byParse = idFormat.parse(probeRaw);
          if (byParse !== null) {
            problems.push(`${label}.parse(${JSON.stringify(probeRaw)}) accepted unsafe value ${JSON.stringify(unsafe)} for part "${part.name}"`);
          }
        }
      }
    }

    const parsed = idFormat.ofParts(validParts);
    if (parsed === null) {
      problems.push(`${label}.ofParts rejected a sample matching every part pattern (${JSON.stringify(validParts)})`);
    } else {
      if (!isSafeId(parsed)) {
        problems.push(`${label}.ofParts produced an id that fails isSafeId (${JSON.stringify(parsed.id)})`);
      }
      const reparsed = idFormat.parse(parsed.id);
      if (reparsed === null) {
        problems.push(`${label}.parse(${JSON.stringify(parsed.id)}) failed to round-trip an id produced by ofParts`);
      } else {
        if (reparsed.id !== parsed.id || reparsed.reach !== parsed.reach) {
          problems.push(`${label} did not round-trip id/reach identically (${JSON.stringify(parsed.id)} -> ${JSON.stringify(reparsed.id)})`);
        }
        if (!metadata.ignoresCase && !sameParts(reparsed, parsed)) {
          problems.push(`${label} did not round-trip parts identically (${JSON.stringify(parsed.parts)} -> ${JSON.stringify(reparsed.parts)})`);
        }
        const rebuilt = idFormat.ofParts(reparsed.parts);
        if (rebuilt === null || rebuilt.id !== parsed.id || rebuilt.reach !== parsed.reach) {
          problems.push(`${label}.ofParts(parse(id).parts) did not rebuild the same id (${JSON.stringify(parsed.id)})`);
        }
      }
    }
  }

  return metadata;
};

const isRequiredObjectValidator = (value: unknown): boolean =>
  isConvexValidator(value) && value.kind === "object" && value.isOptional === "required";

/**
 * Validates a `ResourceProviderDefinition` against the package's name/kind contract and every structural,
 * permission, operation, validator, and ID-safety rule. Returns either the serialized `ResourceProviderManifest`
 * (when `exportName` is provided) or a list of every contract violation found.
 */
export const validateResourceProvider = (input: {
  readonly provider: ResourceProviderDefinition;
  readonly exportName: string;
  readonly packageName: string;
  readonly configuredKind?: string | undefined;
}): Result.Result<ResourceProviderManifest, ReadonlyArray<string>> => {
  const { provider, exportName, packageName, configuredKind } = input;
  const problems: Array<string> = [];

  if (!isValidIdentifier(exportName)) {
    problems.push(`provider export name ${JSON.stringify(exportName)} must be a valid non-reserved JavaScript identifier`);
  }

  if (!KIND_PATTERN.test(provider.kind)) {
    problems.push(`provider.kind ${JSON.stringify(provider.kind)} must be lowercase kebab-case (e.g. "observability" or "object-store")`);
  }

  const expectedKind = expectedKindForPackageName({ packageName, configuredKind });
  if (Result.isFailure(expectedKind)) {
    problems.push(expectedKind.failure);
  } else if (provider.kind !== expectedKind.success) {
    problems.push(`provider.kind is "${provider.kind}", but package "${packageName}" requires kind "${expectedKind.success}"`);
  }

  const rawTypes = Object.entries(provider.resourceTypes);
  if (rawTypes.length === 0) {
    problems.push(`provider "${provider.kind}" must declare at least one resource type in resourceTypes`);
  }

  const moduleOwners = new Map<string, string>();
  const permissionsByType = new Map<string, ReadonlySet<string>>();

  // First pass: collect valid permissions per resource type so cross-type `idArguments` can be checked.
  for (const [typeName, rawType] of rawTypes) {
    if (isRecord(rawType) && Array.isArray(rawType["permissions"])) {
      const perms = rawType["permissions"].filter((p): p is string => typeof p === "string" && p.length > 0);
      permissionsByType.set(typeName, new Set(perms));
    }
  }

  const serializedTypes: Array<SerializedResourceType> = [];

  for (const [typeName, rawType] of rawTypes) {
    const prefix = `resourceTypes.${typeName}`;
    const typeNameError = resourceTypeNameError(typeName);
    if (typeNameError !== undefined) {
      problems.push(`${prefix} key ${JSON.stringify(typeName)} ${typeNameError}`);
    }
    if (!isRecord(rawType)) {
      problems.push(`${prefix} must be a ResourceTypeDefinition object`);
      continue;
    }
    const type = rawType as unknown as ResourceTypeDefinition<any, any, any, any, any, any>;

    if (!isValidIdentifier(type.module)) {
      problems.push(`${prefix}.module (${JSON.stringify(type.module)}) must be a valid non-reserved JavaScript identifier`);
    } else if (RESERVED_MODULE_NAMES.has(type.module)) {
      problems.push(`${prefix}.module cannot be "${type.module}", which is reserved by every connector`);
    } else {
      const previous = moduleOwners.get(type.module);
      if (previous !== undefined) {
        problems.push(`${prefix}.module "${type.module}" collides with resourceTypes.${previous}.module`);
      } else {
        moduleOwners.set(type.module, typeName);
      }
    }

    if (typeof type.label !== "string" || type.label.trim().length === 0) {
      problems.push(`${prefix}.label must be a non-empty string`);
    }
    if (typeof type.description !== "string" || type.description.trim().length === 0) {
      problems.push(`${prefix}.description must be a non-empty string`);
    }

    const shapeNames = ["spec", "resource", "changes", "parent"] as const;
    const serializedShapes: Partial<Record<(typeof shapeNames)[number], ReturnType<typeof serializeValidator> extends Result.Result<infer T, any> ? T : never>> = {};
    for (const shapeName of shapeNames) {
      const shapeValidator = type[shapeName];
      if (!isRequiredObjectValidator(shapeValidator)) {
        problems.push(`${prefix}.${shapeName} must be a required Convex v.object(...) validator`);
      } else {
        const serialized = serializeValidator(shapeValidator, `${prefix}.${shapeName}`);
        if (Result.isFailure(serialized)) {
          problems.push(serialized.failure);
        } else {
          serializedShapes[shapeName] = serialized.success;
        }
      }
    }

    const idMetadata = validateIdFormat({ format: type.id, label: `${prefix}.id`, problems });

    if (!isRecord(type.createdIn)) {
      problems.push(`${prefix}.createdIn must be an object with id, read, and write`);
    } else {
      if (type.createdIn.id !== type.id) {
        validateIdFormat({ format: type.createdIn.id, label: `${prefix}.createdIn.id`, problems });
      }
      if (typeof type.createdIn.read !== "function") problems.push(`${prefix}.createdIn.read must be a function`);
      if (typeof type.createdIn.write !== "function") problems.push(`${prefix}.createdIn.write must be a function`);
    }

    if (!isRecord(type.listedIn)) {
      problems.push(`${prefix}.listedIn must be an object with id, read, and write`);
    } else {
      if (type.listedIn.id !== null && type.listedIn.id !== type.id) {
        validateIdFormat({ format: type.listedIn.id, label: `${prefix}.listedIn.id`, problems });
      }
      if (typeof type.listedIn.read !== "function") problems.push(`${prefix}.listedIn.read must be a function`);
      if (typeof type.listedIn.write !== "function") problems.push(`${prefix}.listedIn.write must be a function`);
    }

    if (typeof type.idAfter !== "function") {
      problems.push(`${prefix}.idAfter must be a function`);
    }

    const permissionList: Array<string> = [];
    const permissionSet = new Set<string>();
    if (!Array.isArray(type.permissions) || type.permissions.length === 0) {
      problems.push(`${prefix}.permissions must be a non-empty array of strings`);
    } else {
      for (const permission of type.permissions) {
        if (typeof permission !== "string" || permission.trim().length === 0) {
          problems.push(`${prefix}.permissions contains an empty or non-string permission`);
        } else if (permissionSet.has(permission)) {
          problems.push(`${prefix}.permissions lists "${permission}" more than once`);
        } else {
          permissionSet.add(permission);
          permissionList.push(permission);
        }
      }
    }

    const requiresValues: Record<(typeof STANDARD_CRUD_ACTIONS)[number], string> = {
      create: "",
      get: "",
      list: "",
      update: "",
      remove: "",
    };
    if (!isRecord(type.requires)) {
      problems.push(`${prefix}.requires must map create, get, list, update, and remove to permissions`);
    } else {
      for (const action of STANDARD_CRUD_ACTIONS) {
        const requiredPermission = (type.requires as Readonly<Record<string, unknown>>)[action];
        if (typeof requiredPermission !== "string" || requiredPermission.length === 0) {
          problems.push(`${prefix}.requires.${action} must be a permission name`);
        } else if (!permissionSet.has(requiredPermission)) {
          problems.push(`${prefix}.requires.${action} names "${requiredPermission}", which is not in ${prefix}.permissions (${permissionList.join(", ")})`);
        } else {
          requiresValues[action] = requiredPermission;
        }
      }
    }

    const serializedOperations: Array<SerializedOperation> = [];
    if (!isRecord(type.operations)) {
      problems.push(`${prefix}.operations must be a record of OperationDefinition objects`);
    } else {
      for (const [operationName, rawOperation] of Object.entries(type.operations)) {
        const opPrefix = `${prefix}.operations.${operationName}`;
        if ((STANDARD_CRUD_ACTIONS as ReadonlyArray<string>).includes(operationName)) {
          problems.push(`${opPrefix} collides with standard CRUD action "${operationName}"`);
          continue;
        }
        if (!isValidIdentifier(operationName)) {
          problems.push(`${opPrefix} name ${JSON.stringify(operationName)} must be a valid non-reserved JavaScript identifier`);
        }
        if (!isRecord(rawOperation)) {
          problems.push(`${opPrefix} must be an OperationDefinition object`);
          continue;
        }
        const operation = rawOperation as unknown as OperationDefinition;

        if (typeof operation.requires !== "string" || !permissionSet.has(operation.requires)) {
          problems.push(`${opPrefix}.requires names ${JSON.stringify(operation.requires)}, which is not in ${prefix}.permissions (${permissionList.join(", ")})`);
        }
        if (operation.authorizeAt !== undefined && operation.authorizeAt !== "createdIn") {
          problems.push(`${opPrefix}.authorizeAt must be "createdIn" when specified`);
        }

        let serializedArgs: Record<string, ReturnType<typeof serializePropertyValidators> extends Result.Result<Record<string, infer F>, any> ? F : never> = {};
        if (!isRecord(operation.args)) {
          problems.push(`${opPrefix}.args must be a record of Convex validators`);
        } else {
          for (const argName of Object.keys(operation.args)) {
            if (argName === "spec" && operation.authorizeAt === "createdIn") continue;
            if ((RESERVED_OPERATION_ARGUMENTS as ReadonlyArray<string>).includes(argName)) {
              problems.push(`${opPrefix}.args.${argName} collides with reserved call argument "${argName}"`);
            }
          }
          const serialized = serializePropertyValidators(operation.args, `${opPrefix}.args`);
          if (Result.isFailure(serialized)) {
            problems.push(serialized.failure);
          } else {
            serializedArgs = serialized.success;
          }
        }

        const serializedReturns = serializeValidator(operation.returns, `${opPrefix}.returns`);
        if (Result.isFailure(serializedReturns)) {
          problems.push(serializedReturns.failure);
        }

        const serializedIdArguments: Array<SerializedIdArgument> = [];
        if (operation.idArguments !== undefined) {
          if (!Array.isArray(operation.idArguments)) {
            problems.push(`${opPrefix}.idArguments must be an array`);
          } else {
            const seenArgs = new Set<string>();
            for (const idArg of operation.idArguments) {
              if (!isRecord(idArg)
                || typeof idArg["argument"] !== "string"
                || typeof idArg["resourceType"] !== "string"
                || typeof idArg["permission"] !== "string") {
                problems.push(`${opPrefix}.idArguments contains a malformed entry`);
                continue;
              }
              const argument = idArg["argument"];
              const resourceType = idArg["resourceType"];
              const permission = idArg["permission"];
              if (seenArgs.has(argument)) {
                problems.push(`${opPrefix}.idArguments declares "${argument}" more than once`);
                continue;
              }
              seenArgs.add(argument);
              const argValidator = isRecord(operation.args) ? operation.args[argument] : undefined;
              if (!isConvexValidator(argValidator) || argValidator.kind !== "string") {
                problems.push(`${opPrefix}.idArguments names "${argument}", which is not a string validator in ${opPrefix}.args`);
              }
              const targetPerms = permissionsByType.get(resourceType);
              if (targetPerms === undefined) {
                problems.push(`${opPrefix}.idArguments.${argument} references unknown resourceType "${resourceType}"`);
              } else if (!targetPerms.has(permission)) {
                problems.push(`${opPrefix}.idArguments.${argument} requires "${permission}", which is not in resourceTypes.${resourceType}.permissions`);
              }
              serializedIdArguments.push({ argument, resourceType, permission });
            }
          }
        }

        if (Result.isSuccess(serializedReturns) && typeof operation.requires === "string" && permissionSet.has(operation.requires)) {
          serializedOperations.push({
            name: operationName,
            requires: operation.requires,
            ...(operation.authorizeAt === "createdIn" ? { authorizeAt: "createdIn" as const } : {}),
            idArguments: serializedIdArguments,
            args: serializedArgs,
            returns: serializedReturns.success,
          });
        }
      }
    }

    if (
      serializedShapes.spec !== undefined
      && serializedShapes.resource !== undefined
      && serializedShapes.changes !== undefined
      && serializedShapes.parent !== undefined
    ) {
      serializedTypes.push({
        name: typeName,
        module: type.module,
        label: type.label,
        description: type.description,
        permissions: permissionList,
        requires: requiresValues,
        spec: serializedShapes.spec,
        resource: serializedShapes.resource,
        changes: serializedShapes.changes,
        parent: serializedShapes.parent,
        ...(idMetadata !== undefined ? { idParts: idMetadata.parts.map((part) => part.name) } : {}),
        operations: serializedOperations,
      });
    }
  }

  if (problems.length > 0) {
    return Result.fail(problems);
  }

  const candidate: ResourceProviderManifest = {
    kind: provider.kind,
    exportName,
    resourceTypes: serializedTypes,
  };
  return Result.mapError(
    Schema.decodeUnknownResult(ResourceProviderManifestSchema)(candidate),
    (error) => [`serialized jive.resourceProvider manifest failed schema validation: ${error.message}`],
  );
};

const deepJsonEqual = (a: unknown, b: unknown): boolean => {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((item, index) => deepJsonEqual(item, b[index]));
  }
  if (typeof a === "object") {
    const aRecord = a as Readonly<Record<string, unknown>>;
    const bRecord = b as Readonly<Record<string, unknown>>;
    const aKeys = Object.keys(aRecord).filter((key) => aRecord[key] !== undefined);
    const bKeys = Object.keys(bRecord).filter((key) => bRecord[key] !== undefined);
    if (aKeys.length !== bKeys.length) return false;
    return aKeys.every(
      (key) => Object.hasOwn(bRecord, key) && bRecord[key] !== undefined && deepJsonEqual(aRecord[key], bRecord[key]),
    );
  }
  return false;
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
  readonly configuredKind?: string | undefined;
  readonly entry: Readonly<Record<string, unknown>>;
}): Result.Result<ResourceProviderManifest, ReadonlyArray<string>> => {
  const candidates = Object.entries(input.entry)
    .filter(([, value]) => isResourceProviderDefinition(value))
    .sort(([a], [b]) => a.localeCompare(b));

  if (candidates.length === 0) {
    return Result.fail([
      `The main entry exports no ResourceProviderDefinition: export your provider (created with defineResourceProvider) from src/index.ts`,
    ]);
  }
  if (candidates.length === 1) {
    const [exportName, provider] = candidates[0]!;
    return validateResourceProvider({
      provider: provider as ResourceProviderDefinition,
      exportName,
      packageName: input.packageName,
      configuredKind: input.configuredKind,
    });
  }

  const validatedManifests: Array<{
    readonly manifest: ResourceProviderManifest;
    readonly typesByName: ReadonlyMap<string, SerializedResourceType>;
    readonly keys: ReadonlySet<string>;
  }> = [];
  const validationErrors: Array<string> = [];

  for (const [exportName, provider] of candidates) {
    const validated = validateResourceProvider({
      provider: provider as ResourceProviderDefinition,
      exportName,
      packageName: input.packageName,
      configuredKind: input.configuredKind,
    });
    if (Result.isFailure(validated)) {
      for (const problem of validated.failure) {
        validationErrors.push(`export "${exportName}": ${problem}`);
      }
    } else {
      const typesByName = new Map(validated.success.resourceTypes.map((rt) => [rt.name, rt]));
      validatedManifests.push({
        manifest: validated.success,
        typesByName,
        keys: new Set(typesByName.keys()),
      });
    }
  }

  if (validationErrors.length > 0) {
    return Result.fail(validationErrors);
  }

  const superset = validatedManifests.find((candidate) =>
    validatedManifests.every((other) => other === candidate || isStrictSupersetOf(candidate.keys, other.keys)),
  );

  if (superset === undefined) {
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

  const conflicts: Array<string> = [];
  for (const other of validatedManifests) {
    if (other === superset) continue;
    for (const resourceType of other.manifest.resourceTypes) {
      const supersetType = superset.typesByName.get(resourceType.name);
      if (supersetType === undefined || !deepJsonEqual(supersetType, resourceType)) {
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
