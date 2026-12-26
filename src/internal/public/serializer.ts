import type { ObjectFieldType, RecordKeyValidatorJSON, ValidatorJSON } from "convex/values";
import { Option, Predicate, Record, Result, Schema } from "effect";

/**
 * Serializes Convex runtime validators (constructed with `v.*`) into Convex's canonical JSON shape (`ValidatorJSON`),
 * reading only public properties (`isConvexValidator`, `kind`, `isOptional`, `fields`, `element`, `members`, `key`,
 * `value`, `tableName`, `fnType`, `args`, `returns`). Used when writing `jive.resourceProvider` into a provider's
 * published `package.json` so CLI and web consumers can inspect resource schemas without executing package code.
 */

export type SerializedValidator = ValidatorJSON;
export type SerializedObjectField = ObjectFieldType;

/** Checks whether an unknown value is a Convex validator object. */
export const isConvexValidator = (
  value: unknown,
): value is Readonly<Record<string, unknown>> & {
  readonly isConvexValidator: true;
  readonly kind: string;
  readonly isOptional: "required" | "optional";
} =>
  Predicate.isObject(value) &&
  value["isConvexValidator"] === true &&
  typeof value["kind"] === "string" &&
  (value["isOptional"] === "required" || value["isOptional"] === "optional");

/** The values a literal validator can hold that JSON can too: Convex allows a bigint as well, and never null. */
const LiteralValue = Schema.Union([Schema.String, Schema.Finite, Schema.Boolean]);
const isLiteralValue = Schema.is(LiteralValue);

const FunctionTypeSchema = Schema.Literals(["query", "mutation", "action"]);

const serializeId = (value: Readonly<Record<string, unknown>>, path: string): Result.Result<{ type: "id"; tableName: string }, string> => {
  const tableName = value["tableName"];
  if (typeof tableName !== "string" || tableName.length === 0) return Result.fail(`${path} id validator has no tableName`);
  return Result.succeed({ type: "id", tableName });
};

/** Serializes each member of a union, up to the first that can't be. */
const serializeMembers = <Serialized>(
  value: Readonly<Record<string, unknown>>,
  path: string,
  serializeMember: (member: unknown, memberPath: string) => Result.Result<Serialized, string>,
): Result.Result<{ type: "union"; value: Array<Serialized> }, string> => {
  const rawMembers: unknown = value["members"];
  if (!Array.isArray(rawMembers)) return Result.fail(`${path} union validator has no members array`);
  const members = Result.all(rawMembers.map((member: unknown, index) => serializeMember(member, `${path}.members[${index}]`)));
  return Result.map(members, (serialized) => ({ type: "union", value: serialized }));
};

const serializeRecordKey = (value: unknown, path: string): Result.Result<RecordKeyValidatorJSON, string> => {
  if (!isConvexValidator(value)) return Result.fail(`${path} is not a Convex validator`);
  if (value.isOptional === "optional") return Result.fail(`${path} record key validator cannot be optional`);
  switch (value.kind) {
    case "string":
      return Result.succeed({ type: "string" });
    case "id":
      return serializeId(value, path);
    case "union":
      return serializeMembers(value, path, serializeRecordKey);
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
      const literal = value["value"];
      return isLiteralValue(literal)
        ? Result.succeed({ type: "literal", value: literal })
        : Result.fail(`${path} literal validator holds a non-JSON value (${typeof literal})`);
    }
    case "id":
      return serializeId(value, path);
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
      if (!Predicate.isObject(rawFields)) return Result.fail(`${path} object validator has no fields record`);
      const fields = serializePropertyValidators(rawFields, path);
      return Result.map(fields, (serialized) => ({ type: "object", value: serialized }));
    }
    case "union":
      return serializeMembers(value, path, (member, memberPath) =>
        isConvexValidator(member) && member.isOptional === "optional"
          ? Result.fail(`${memberPath} union member cannot be optional`)
          : serializeValidator(member, memberPath),
      );
    case "function": {
      const part = (name: "args" | "returns") =>
        Result.transposeMapOption(Option.fromUndefinedOr(value[name]), (validator) => serializeValidator(validator, `${path}.${name}`));
      return Result.map(Result.all({ args: part("args"), returns: part("returns") }), ({ args, returns }) => ({
        type: "function",
        ...Option.match(Option.liftPredicate(value["fnType"], Schema.is(FunctionTypeSchema)), { onNone: () => ({}), onSome: (fnType) => ({ fnType }) }),
        ...Record.getSomes({ args, returns }),
      }));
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
): Result.Result<Record<string, SerializedObjectField>, string> =>
  Result.map(
    Result.all(
      Object.entries(fields).map(([name, validator]) => Result.map(serializeObjectField(validator, `${path}.${name}`), (field) => [name, field] as const)),
    ),
    (entries) => Object.fromEntries(entries),
  );

const SerializedRecordKeySchema: Schema.Codec<RecordKeyValidatorJSON> = Schema.suspend(() =>
  Schema.Union([
    Schema.Struct({ type: Schema.Literal("string") }),
    Schema.Struct({ type: Schema.Literal("id"), tableName: Schema.NonEmptyString }),
    Schema.Struct({ type: Schema.Literal("union"), value: Schema.mutable(Schema.Array(SerializedRecordKeySchema)) }),
  ]),
);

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
    Schema.Struct({ type: Schema.Literal("literal"), value: LiteralValue }),
    Schema.Struct({ type: Schema.Literal("id"), tableName: Schema.NonEmptyString }),
    Schema.Struct({ type: Schema.Literal("array"), value: SerializedValidatorSchema }),
    Schema.Struct({
      type: Schema.Literal("record"),
      keys: SerializedRecordKeySchema,
      values: Schema.Struct({ fieldType: SerializedValidatorSchema, optional: Schema.Literal(false) }),
    }),
    Schema.Struct({ type: Schema.Literal("object"), value: Schema.Record(Schema.String, SerializedObjectFieldSchema) }),
    Schema.Struct({ type: Schema.Literal("union"), value: Schema.mutable(Schema.Array(SerializedValidatorSchema)) }),
    Schema.Struct({
      type: Schema.Literal("function"),
      fnType: Schema.optionalKey(FunctionTypeSchema),
      args: Schema.optionalKey(SerializedValidatorSchema),
      returns: Schema.optionalKey(SerializedValidatorSchema),
    }),
  ]),
);

/** Runtime Effect Schema matching Convex's `ObjectFieldType` (`{ fieldType, optional }`). */
export const SerializedObjectFieldSchema: Schema.Codec<SerializedObjectField> = Schema.Struct({
  fieldType: SerializedValidatorSchema,
  optional: Schema.Boolean,
});
