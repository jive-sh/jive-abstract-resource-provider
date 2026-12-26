import { expect, test } from "bun:test";
import { isSafeId } from "jive-abstract-resource-provider";
import { itemId, resourceProvider } from "./index";

test("resourceProvider declares expected kind and resource types", () => {
  expect(resourceProvider.kind).toBe("example-provider");
  expect(resourceProvider.resourceTypes.item.module).toBe("items");
});

test("itemId round-trips valid IDs and rejects unsafe characters", () => {
  const parsed = itemId.parse("acme/widget-1");
  expect(parsed).not.toBeNull();
  expect(parsed!.id).toBe("acme/widget-1");
  expect(parsed!.reach).toBe("acme");
  expect(isSafeId(parsed!)).toBe(true);
  expect(itemId.ofParts(parsed!.parts)).toEqual(parsed);

  for (const unsafe of ["", "*", "acme/*", "acme/..", "acme/a?b", "acme/a#b", "acme/a b"]) {
    expect(itemId.parse(unsafe)).toBeNull();
  }
});
