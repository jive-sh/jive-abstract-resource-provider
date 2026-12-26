import { expect, test } from "bun:test";
import { Option } from "effect";
import { isSafeId } from "jive-abstract-resource-provider";
import { itemId, resourceProvider } from "./index";

test("resourceProvider declares expected kind and resource types", () => {
  expect(resourceProvider.kind).toBe("example-provider");
  expect(resourceProvider.resourceTypes.item.module).toBe("items");
});

test("itemId reads an id into its parts, and the parts back into the same id", () => {
  const parsed = { id: "acme/widget-1", reach: "acme", parts: { account: "acme", name: "widget-1" } };
  expect(itemId.parseId("acme/widget-1")).toEqual(Option.some(parsed));
  expect(itemId.fromParts(parsed.parts)).toEqual(Option.some(parsed));
  expect(isSafeId(parsed)).toBe(true);
});

test.each(["", "*", "acme/*", "acme/..", "acme/a?b", "acme/a#b", "acme/a b"])("itemId refuses %p", (unsafe) => {
  expect(itemId.parseId(unsafe)).toEqual(Option.none());
});

test("an item is created at the id its spec names", () => {
  const { createdIn } = resourceProvider.resourceTypes.item;
  const spec = { account: "acme", name: "widget-1" };
  const maybeWritten = Option.map(createdIn.readId(spec), (parsed) => createdIn.write({ account: "other", name: "other" }, parsed));
  expect(maybeWritten).toEqual(Option.some(spec));
});
