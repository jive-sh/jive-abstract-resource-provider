import { describe, expect, test } from "bun:test";
import { v } from "convex/values";
import { Result, Schema } from "effect";
import {
  isConvexValidator,
  SerializedValidatorSchema,
  serializePropertyValidators,
  serializeValidator,
} from "./serializer";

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

    const serialized = serializeValidator(complex);
    expect(Result.isSuccess(serialized)).toBe(true);
    if (Result.isFailure(serialized)) return;

    const decoded = Schema.decodeUnknownSync(SerializedValidatorSchema)(serialized.success);
    expect(decoded).toEqual({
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
    });
  });

  test("serializePropertyValidators preserves optional flags and rejects non-validators", () => {
    const ok = serializePropertyValidators({ key: v.string(), cursor: v.optional(v.string()) }, "args");
    expect(Result.isSuccess(ok)).toBe(true);
    if (Result.isSuccess(ok)) {
      expect(ok.success["key"]).toEqual({ fieldType: { type: "string" }, optional: false });
      expect(ok.success["cursor"]).toEqual({ fieldType: { type: "string" }, optional: true });
    }

    const bad = serializePropertyValidators({ key: "not-a-validator" }, "args");
    expect(Result.isFailure(bad)).toBe(true);
  });
});
