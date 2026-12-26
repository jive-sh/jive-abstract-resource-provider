import { describe, expect, test } from "bun:test";
import { v } from "convex/values";
import { Option, Result, Schema } from "effect";
import { isConvexValidator, SerializedValidatorSchema, serializePropertyValidators, serializeValidator } from "./serializer";

describe("serializer", () => {
  test("serializes every standard Convex validator kind and validates with SerializedValidatorSchema", () => {
    const complex = v.object({
      id: v.id("monitors"),
      name: v.string(),
      count: v.number(),
      big: v.int64(),
      active: v.boolean(),
      empty: v.null(),
      raw: v.bytes(),
      anything: v.any(),
      tag: v.literal("v1"),
      note: v.optional(v.string()),
      items: v.array(v.string()),
      labels: v.record(v.string(), v.union(v.string(), v.number())),
    });

    expect(isConvexValidator(complex)).toBe(true);
    expect(isConvexValidator({ kind: "string" })).toBe(false);

    const decoded = Result.flatMap(serializeValidator(complex), Schema.decodeUnknownResult(SerializedValidatorSchema));
    expect(decoded).toEqual(
      Result.succeed({
        type: "object",
        value: {
          id: { fieldType: { type: "id", tableName: "monitors" }, optional: false },
          name: { fieldType: { type: "string" }, optional: false },
          count: { fieldType: { type: "number" }, optional: false },
          big: { fieldType: { type: "bigint" }, optional: false },
          active: { fieldType: { type: "boolean" }, optional: false },
          empty: { fieldType: { type: "null" }, optional: false },
          raw: { fieldType: { type: "bytes" }, optional: false },
          anything: { fieldType: { type: "any" }, optional: false },
          tag: { fieldType: { type: "literal", value: "v1" }, optional: false },
          note: { fieldType: { type: "string" }, optional: true },
          items: { fieldType: { type: "array", value: { type: "string" } }, optional: false },
          labels: {
            fieldType: {
              type: "record",
              keys: { type: "string" },
              values: {
                fieldType: { type: "union", value: [{ type: "string" }, { type: "number" }] },
                optional: false,
              },
            },
            optional: false,
          },
        },
      }),
    );
  });

  test("serializePropertyValidators preserves optional flags and rejects non-validators", () => {
    expect(serializePropertyValidators({ key: v.string(), cursor: v.optional(v.string()) }, "args")).toEqual(
      Result.succeed({ key: { fieldType: { type: "string" }, optional: false }, cursor: { fieldType: { type: "string" }, optional: true } }),
    );
    expect(serializePropertyValidators({ fine: v.string(), key: "not-a-validator", other: 5 }, "args")).toEqual(
      Result.fail("args.key is not a Convex validator"),
    );
  });

  /** A validator as Convex makes it at runtime, for the shapes its types don't let `v` build. */
  const validator = (kind: string, fields: Record<string, unknown>) => ({ isConvexValidator: true, isOptional: "required", kind, ...fields });

  test.each([
    { name: "nothing", value: Option.none(), problem: "p is not a Convex validator" },
    { name: "a kind of a later Convex", value: validator("future", {}), problem: 'p has unsupported Convex validator kind "future"' },
    { name: "a bigint literal", value: v.literal(1n), problem: "p literal validator holds a non-JSON value (bigint)" },
    { name: "an infinite literal", value: validator("literal", { value: Infinity }), problem: "p literal validator holds a non-JSON value (number)" },
    { name: "an id without a table", value: validator("id", { tableName: "" }), problem: "p id validator has no tableName" },
    { name: "an array of nothing", value: validator("array", {}), problem: "p.element is not a Convex validator" },
    { name: "an object without fields", value: validator("object", {}), problem: "p object validator has no fields record" },
    { name: "a union without members", value: validator("union", {}), problem: "p union validator has no members array" },
    { name: "a union of no validator", value: validator("union", { members: [v.string(), 5] }), problem: "p.members[1] is not a Convex validator" },
    {
      name: "a union with an optional member",
      value: validator("union", { members: [v.string(), v.optional(v.string())] }),
      problem: "p.members[1] union member cannot be optional",
    },
    {
      name: "a record by number",
      value: validator("record", { key: v.number(), value: v.string() }),
      problem: 'p.key has unsupported record key validator kind "float64"',
    },
    {
      name: "a record by an optional key",
      value: validator("record", { key: v.optional(v.string()), value: v.string() }),
      problem: "p.key record key validator cannot be optional",
    },
    {
      name: "a record of optional values",
      value: validator("record", { key: v.string(), value: v.optional(v.string()) }),
      problem: "p.value record value validator cannot be optional",
    },
    { name: "a record of no validator", value: validator("record", { key: v.string() }), problem: "p.value is not a Convex validator" },
    { name: "a function of no arguments validator", value: validator("function", { args: 5 }), problem: "p.args is not a Convex validator" },
  ])("refuses $name", ({ value, problem }) => {
    expect(serializeValidator(value, "p")).toEqual(Result.fail(problem));
  });

  test.each([
    { name: "that says nothing", value: validator("function", {}), json: { type: "function" } },
    {
      name: "with its type, arguments and answer",
      value: validator("function", { fnType: "query", args: v.object({}), returns: v.null() }),
      json: { type: "function", fnType: "query", args: { type: "object", value: {} }, returns: { type: "null" } },
    },
    {
      name: "of a type this package doesn't know",
      value: validator("function", { fnType: "future", args: v.any() }),
      json: { type: "function", args: { type: "any" } },
    },
  ])("a function validator $name keeps only what it says", ({ value, json }) => {
    expect(Result.map(serializeValidator(value), (serialized) => JSON.stringify(serialized))).toEqual(Result.succeed(JSON.stringify(json)));
  });

  test("records may be keyed by ids and unions of them", () => {
    const byIdOrText = v.record(v.union(v.id("monitors"), v.string()), v.boolean());
    expect(serializeValidator(byIdOrText)).toEqual(
      Result.succeed({
        type: "record",
        keys: { type: "union", value: [{ type: "id", tableName: "monitors" }, { type: "string" }] },
        values: { fieldType: { type: "boolean" }, optional: false },
      }),
    );
  });
});
