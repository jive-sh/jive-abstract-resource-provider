import type { ObjectFieldType, RecordKeyValidatorJSON, ValidatorJSON } from "convex/values";
import { Result, Schema } from "effect";

/**
 * Serializes Convex runtime validators (constructed with `v.*`) into Convex's canonical JSON shape (`ValidatorJSON`),
 * reading only public properties (`isConvexValidator`, `kind`, `isOptional`, `fields`, `element`, `members`, `key`,
 * `value`, `tableName`, `fnType`, `args`, `returns`). Used when writing `jive.resourceProvider` into a provider's
 * published `package.json` so CLI and web consumers can inspect resource schemas without executing package code.
 */

export type SerializedValidator = ValidatorJSON;
export type SerializedObjectField = ObjectFieldType;

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Checks whether an unknown value is a Convex validator object. */
export const isConvexValidator = (value: unknown): value is Readonly<Record<string, unknown>> & {
  readonly isConvexValidator: true;
  readonly kind: string;
  readonly isOptional: "required" | "optional";
} =>
  isRecord(value)
  && value["isConvexValidator"] === true
  && typeof value["kind"] === "string"
  && (value["isOptional"] === "required" || value["isOptional"] === "optional");

const serializeLiteralValue = (value: unknown, path: string): Result.Result<string | number | boolean | null, string> => {
  if (value === null || typeof value === "string" || typeof value === "boolean") {
    return Result.succeed(value);
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return Result.succeed(value);
  }
  return Result.fail(`${path} literal validator holds a non-JSON value (${typeof value})`);
};

const serializeRecordKey = (value: unknown, path: string): Result.Result<RecordKeyValidatorJSON, string> => {
  if (!isConvexValidator(value)) return Result.fail(`${path} is not a Convex validator`);
  if (value.isOptional === "optional") return Result.fail(`${path} record key validator cannot be optional`);
  switch (value.kind) {
    case "string":
      return Result.succeed({ type: "string" });
    case "id": {
      const tableName = value["tableName"];
      if (typeof tableName !== "string" || tableName.length === 0) return Result.fail(`${path} id validator has no tableName`);
      return Result.succeed({ type: "id", tableName });
    }
    case "union": {
      const rawMembers = value["members"];
      if (!Array.isArray(rawMembers)) return Result.fail(`${path} union validator has no members array`);
      const members: Array<RecordKeyValidatorJSON> = [];
      for (const [index, member] of rawMembers.entries()) {
        const serialized = serializeRecordKey(member, `${path}.members[${index}]`);
        if (Result.isFailure(serialized)) return serialized;
        members.push(serialized.success);
      }
      return Result.succeed({ type: "union", value: members });
    }
    default:
      return Result.fail(`${path} has unsupported record key validator kind "${value.kind}"`);
  }
};

/** Serializes any Convex validator into `ValidatorJSON`, rejecting optionality only when disallowed by the caller. */
export const serializeValidator = (value: unknown, path = "validator"): Result.Result<SerializedValidator, string> => {
  if (!isConvexValidator(value)) return Result.fail(`${path} is not a Convex validator`);
  switch (value.kind) {
    case "null":
      return Result.succeed({ type: "null" });
    case "float64":
      return Result.succeed({ type: "number" });
    case "int64":
      return Result.succeed({ type: "bigint" });
    case "commitTs":
      return Result.succeed({ type: "commitTs" });
    case "boolean":
      return Result.succeed({ type: "boolean" });
    case "string":
      return Result.succeed({ type: "string" });
    case "bytes":
      return Result.succeed({ type: "bytes" });
    case "any":
      return Result.succeed({ type: "any" });
    case "literal": {
      const literal = serializeLiteralValue(value["value"], path);
      return Result.map(literal, (jsonValue) => ({ type: "literal", value: jsonValue }));
    }
    case "id": {
      const tableName = value["tableName"];
      if (typeof tableName !== "string" || tableName.length === 0) return Result.fail(`${path} id validator has no tableName`);
      return Result.succeed({ type: "id", tableName });
    }
    case "array": {
      const element = serializeValidator(value["element"], `${path}.element`);
      return Result.map(element, (serialized) => ({ type: "array", value: serialized }));
    }
    case "record": {
      const keys = serializeRecordKey(value["key"], `${path}.key`);
      if (Result.isFailure(keys)) return keys;
      const rawValue = value["value"];
      if (!isConvexValidator(rawValue)) return Result.fail(`${path}.value is not a Convex validator`);
      if (rawValue.isOptional === "optional") return Result.fail(`${path}.value record value validator cannot be optional`);
      const serializedValue = serializeValidator(rawValue, `${path}.value`);
      return Result.map(serializedValue, (fieldType) => ({
        type: "record",
        keys: keys.success,
        values: { fieldType, optional: false },
      }));
    }
    case "object": {
      const rawFields = value["fields"];
      if (!isRecord(rawFields)) return Result.fail(`${path} object validator has no fields record`);
      const fields = serializePropertyValidators(rawFields, path);
      return Result.map(fields, (serialized) => ({ type: "object", value: serialized }));
    }
    case "union": {
      const rawMembers = value["members"];
      if (!Array.isArray(rawMembers)) return Result.fail(`${path} union validator has no members array`);
      const members: Array<SerializedValidator> = [];
      for (const [index, member] of rawMembers.entries()) {
        if (!isConvexValidator(member)) return Result.fail(`${path}.members[${index}] is not a Convex validator`);
        if (member.isOptional === "optional") return Result.fail(`${path}.members[${index}] union member cannot be optional`);
        const serialized = serializeValidator(member, `${path}.members[${index}]`);
        if (Result.isFailure(serialized)) return serialized;
        members.push(serialized.success);
      }
      return Result.succeed({ type: "union", value: members });
    }
    case "function": {
      const fnType = value["fnType"];
      const args = value["args"] !== undefined ? serializeValidator(value["args"], `${path}.args`) : undefined;
      if (args !== undefined && Result.isFailure(args)) return args;
      const returns = value["returns"] !== undefined ? serializeValidator(value["returns"], `${path}.returns`) : undefined;
      if (returns !== undefined && Result.isFailure(returns)) return returns;
      const out: Extract<SerializedValidator, { type: "function" }> = {
        type: "function",
        ...(fnType === "query" || fnType === "mutation" || fnType === "action" ? { fnType } : {}),
        ...(args !== undefined ? { args: args.success } : {}),
        ...(returns !== undefined ? { returns: returns.success } : {}),
      };
      return Result.succeed(out);
    }
    default:
      return Result.fail(`${path} has unsupported Convex validator kind "${value.kind}"`);
  }
};

/** Serializes a single property validator (preserving whether it is optional). */
export const serializeObjectField = (value: unknown, path: string): Result.Result<SerializedObjectField, string> => {
  if (!isConvexValidator(value)) return Result.fail(`${path} is not a Convex validator`);
  const fieldType = serializeValidator(value, path);
  return Result.map(fieldType, (serialized) => ({
    fieldType: serialized,
    optional: value.isOptional === "optional",
  }));
};

/** Serializes a map of Convex property validators (e.g. an object's fields or an operation's `args`). */
export const serializePropertyValidators = (
  fields: Readonly<Record<string, unknown>>,
  path: string,
): Result.Result<Record<string, SerializedObjectField>, string> => {
  const result: Record<string, SerializedObjectField> = {};
  for (const [name, validator] of Object.entries(fields)) {
    const serialized = serializeObjectField(validator, `${path}.${name}`);
    if (Result.isFailure(serialized)) return Result.fail(serialized.failure);
    result[name] = serialized.success;
  }
  return Result.succeed(result);
};

const SerializedRecordKeySchema: Schema.Codec<RecordKeyValidatorJSON> = Schema.suspend(() =>
  Schema.Union([
    Schema.Struct({ type: Schema.Literal("string") }),
    Schema.Struct({ type: Schema.Literal("id"), tableName: Schema.NonEmptyString }),
    Schema.Struct({ type: Schema.Literal("union"), value: Schema.Array(SerializedRecordKeySchema) }),
  ]),
) as unknown as Schema.Codec<RecordKeyValidatorJSON>;

/** Runtime Effect Schema matching Convex's `ValidatorJSON`, for decoding `jive.resourceProvider` manifests. */
export const SerializedValidatorSchema: Schema.Codec<SerializedValidator> = Schema.suspend(() =>
  Schema.Union([
    Schema.Struct({ type: Schema.Literal("null") }),
    Schema.Struct({ type: Schema.Literal("number") }),
    Schema.Struct({ type: Schema.Literal("bigint") }),
    Schema.Struct({ type: Schema.Literal("commitTs") }),
    Schema.Struct({ type: Schema.Literal("boolean") }),
    Schema.Struct({ type: Schema.Literal("string") }),
    Schema.Struct({ type: Schema.Literal("bytes") }),
    Schema.Struct({ type: Schema.Literal("any") }),
    Schema.Struct({ type: Schema.Literal("literal"), value: Schema.Unknown }),
    Schema.Struct({ type: Schema.Literal("id"), tableName: Schema.NonEmptyString }),
    Schema.Struct({ type: Schema.Literal("array"), value: SerializedValidatorSchema }),
    Schema.Struct({
      type: Schema.Literal("record"),
      keys: SerializedRecordKeySchema,
      values: Schema.Struct({ fieldType: SerializedValidatorSchema, optional: Schema.Literal(false) }),
    }),
    Schema.Struct({ type: Schema.Literal("object"), value: Schema.Record(Schema.String, SerializedObjectFieldSchema) }),
    Schema.Struct({ type: Schema.Literal("union"), value: Schema.Array(SerializedValidatorSchema) }),
    Schema.Struct({
      type: Schema.Literal("function"),
      fnType: Schema.optionalKey(Schema.Literals(["query", "mutation", "action"])),
      args: Schema.optionalKey(SerializedValidatorSchema),
      returns: Schema.optionalKey(SerializedValidatorSchema),
    }),
  ]),
) as unknown as Schema.Codec<SerializedValidator>;

/** Runtime Effect Schema matching Convex's `ObjectFieldType` (`{ fieldType, optional }`). */
export const SerializedObjectFieldSchema: Schema.Codec<SerializedObjectField> = Schema.Struct({
  fieldType: SerializedValidatorSchema,
  optional: Schema.Boolean,
}) as unknown as Schema.Codec<SerializedObjectField>;
