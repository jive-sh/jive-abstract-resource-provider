import { describe, expect, test } from "bun:test";
import { Option } from "effect";
import { getSegmentedIdExample, getSegmentedIdMetadata, isSafeId, segmentedId, segmentedIdWithExample, type IdPart } from "./ids";

describe("isSafeId", () => {
  test.each([
    { label: "simple single segment", parsed: { id: "acme", reach: "acme", parts: { org: "acme" } }, expected: true },
    { label: "multi-segment ascii", parsed: { id: "acme/site-1_a.b", reach: "acme", parts: { org: "acme", repo: "site-1_a.b" } }, expected: true },
    { label: "wildcard star", parsed: { id: "*", reach: "acme", parts: { org: "*" } }, expected: false },
    { label: "embedded star", parsed: { id: "acme/a*b", reach: "acme", parts: { org: "acme", repo: "a*b" } }, expected: false },
    { label: "dot segment", parsed: { id: "acme/.", reach: "acme", parts: { org: "acme", repo: "." } }, expected: false },
    { label: "double-dot segment", parsed: { id: "acme/..", reach: "acme", parts: { org: "acme", repo: ".." } }, expected: false },
    { label: "empty segment", parsed: { id: "acme//site", reach: "acme", parts: { org: "acme", repo: "site" } }, expected: false },
    { label: "question mark", parsed: { id: "acme/a?b", reach: "acme", parts: { org: "acme", repo: "a?b" } }, expected: false },
    { label: "hash", parsed: { id: "acme/a#b", reach: "acme", parts: { org: "acme", repo: "a#b" } }, expected: false },
    { label: "percent encoding", parsed: { id: "acme/a%20b", reach: "acme", parts: { org: "acme", repo: "a%20b" } }, expected: false },
    { label: "backslash", parsed: { id: "acme/a\\b", reach: "acme", parts: { org: "acme", repo: "a\\b" } }, expected: false },
    { label: "space", parsed: { id: "acme/a b", reach: "acme", parts: { org: "acme", repo: "a b" } }, expected: false },
    { label: "non-ASCII", parsed: { id: "acme/héllo", reach: "acme", parts: { org: "acme", repo: "héllo" } }, expected: false },
    { label: "part containing slash", parsed: { id: "acme/site", reach: "acme", parts: { org: "ac/me", repo: "site" } }, expected: false },
  ])("$label -> $expected", ({ parsed, expected }) => {
    expect(isSafeId(parsed)).toBe(expected);
  });
});

describe("segmentedIdWithExample", () => {
  const format = {
    parts: [
      { name: "team", allowed: /^[a-z]+$/ },
      { name: "key", allowed: /^k-[0-9]{4}$/ },
    ],
    ignoresCase: true,
    reach: "team",
  } as const;
  const example = { team: "acme", key: "k-0001" };

  test("reads ids as segmentedId does, and keeps the example out of sight", () => {
    const [plain, exemplified] = [segmentedId(format), segmentedIdWithExample({ ...format, example })];
    for (const text of ["acme/k-1234", "acme/k-12", "acme/*", "*", "acme", "acme/k-1234/x"]) expect(exemplified.parseId(text)).toEqual(plain.parseId(text));
    expect(exemplified.fromParts(example)).toEqual(plain.fromParts(example));
    expect(getSegmentedIdMetadata(exemplified)).toEqual(getSegmentedIdMetadata(plain));
    expect(Object.keys(exemplified)).toEqual(Object.keys(plain));
    expect(getSegmentedIdExample(exemplified)).toEqual(Option.some(example));
    expect(getSegmentedIdExample(plain)).toEqual(Option.none());
  });

  test("refuses an example that is no id of the format", () => {
    expect(() => segmentedIdWithExample({ ...format, example: { team: "acme", key: "*" } })).toThrow(
      'the example {"team":"acme","key":"*"} is no id of its own format',
    );
  });
});

describe("segmentedId", () => {
  const parts: ReadonlyArray<IdPart<"owner" | "repo">> = [
    { name: "owner", allowed: /^[A-Za-z0-9-]+$/ },
    { name: "repo", allowed: /^[A-Za-z0-9._-]+$/ },
  ];

  test("parses and round-trips case-insensitive ids with lowercase id and reach", () => {
    const repoId = segmentedId({ parts, ignoresCase: true, reach: "owner" });
    const parsed = { id: "acme/my-repo", reach: "acme", parts: { owner: "Acme", repo: "My-Repo" } };
    expect(repoId.parseId("Acme/My-Repo")).toEqual(Option.some(parsed));
    expect(repoId.fromParts(parsed.parts)).toEqual(Option.some(parsed));
    expect(repoId.parseId("ABC/Repo")).toEqual(Option.some({ id: "abc/repo", reach: "abc", parts: { owner: "ABC", repo: "Repo" } }));
  });

  test.each(["", "only-one", "a/b/c", "Acme/..", "Acme/", "/Acme", "Acme/a b", "Acme/*", "Acme/repo\n"])("refuses %p", (text) => {
    expect(segmentedId({ parts, ignoresCase: true, reach: "owner" }).parseId(text)).toEqual(Option.none());
  });

  test("refuses parts a pattern doesn't match as a whole, whatever alternatives it has", () => {
    const format = segmentedId({ parts: [{ name: "name", allowed: /^a|ab$/ }], ignoresCase: false, reach: "name" });
    expect(format.parseId("a")).toEqual(Option.some({ id: "a", reach: "a", parts: { name: "a" } }));
    expect(format.parseId("ab")).toEqual(Option.none());
    expect(format.fromParts({ name: "xab" })).toEqual(Option.none());
    expect(segmentedId({ parts, ignoresCase: false, reach: "owner" }).fromParts({ owner: "Acme", repo: "a/b" })).toEqual(Option.none());
  });

  test("refuses parts that lack one, and one that only an object's prototype has", () => {
    const format = segmentedId({ parts: [{ name: "constructor", allowed: /^[a-z]+$/ }], ignoresCase: false, reach: "constructor" });
    expect(Reflect.apply(format.fromParts, format, [{}])).toEqual(Option.none());
    expect(format.parseId("abc")).toEqual(Option.some({ id: "abc", reach: "abc", parts: { constructor: "abc" } }));
  });

  test("preserves case in id and reach when ignoresCase is false", () => {
    const repoId = segmentedId({ parts, ignoresCase: false, reach: "owner" });
    const parsed = { id: "Acme/My-Repo", reach: "Acme", parts: { owner: "Acme", repo: "My-Repo" } };
    expect(repoId.parseId("Acme/My-Repo")).toEqual(Option.some(parsed));
    expect(repoId.fromParts(parsed.parts)).toEqual(Option.some(parsed));
  });

  test("keeps mixed-case single-segment ids distinct in id and reach when ignoresCase is false", () => {
    const driveId = segmentedId({ parts: [{ name: "file", allowed: /^[A-Za-z0-9_-]+$/ }], ignoresCase: false, reach: "file" });
    const mixedCase = "1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms";
    expect(driveId.parseId(mixedCase)).toEqual(Option.some({ id: mixedCase, reach: mixedCase, parts: { file: mixedCase } }));
    expect(driveId.fromParts({ file: mixedCase })).toEqual(Option.some({ id: mixedCase, reach: mixedCase, parts: { file: mixedCase } }));
    expect(driveId.parseId("ABC")).toEqual(Option.some({ id: "ABC", reach: "ABC", parts: { file: "ABC" } }));
    expect(driveId.parseId("abc")).toEqual(Option.some({ id: "abc", reach: "abc", parts: { file: "abc" } }));
  });

  test("exposes segmentedId metadata via getSegmentedIdMetadata without polluting enumerable keys", () => {
    const repoId = segmentedId({ parts, ignoresCase: true, reach: "owner" });
    expect(Object.keys(repoId).sort()).toEqual(["fromParts", "parseId"]);
    expect(getSegmentedIdMetadata(repoId)).toEqual(Option.some({ parts, ignoresCase: true, reach: "owner" }));
  });

  test("a format of its own has no metadata", () => {
    expect(getSegmentedIdMetadata({ parseId: () => Option.none(), fromParts: () => Option.none() })).toEqual(Option.none());
  });

  test("rejects unanchored or stateful regex flags", () => {
    expect(() =>
      segmentedId({
        parts: [{ name: "a", allowed: /[a-z]+/ }],
        ignoresCase: false,
        reach: "a",
      }),
    ).toThrow();
    expect(() =>
      segmentedId({
        parts: [{ name: "a", allowed: /^[a-z]+$/g }],
        ignoresCase: false,
        reach: "a",
      }),
    ).toThrow();
  });
});
