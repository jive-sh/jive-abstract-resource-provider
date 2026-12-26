import { describe, expect, test } from "bun:test";
import { isSafeId, readSegmentedIdMetadata, segmentedId, type IdPart } from "./ids";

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

describe("segmentedId", () => {
  const parts: ReadonlyArray<IdPart<"owner" | "repo">> = [
    { name: "owner", allowed: /^[A-Za-z0-9-]+$/ },
    { name: "repo", allowed: /^[A-Za-z0-9._-]+$/ },
  ];

  test("parses and round-trips case-insensitive ids with lowercase reach", () => {
    const repoId = segmentedId({ parts, ignoresCase: true, reach: "owner" });
    const parsed = repoId.parse("Acme/My-Repo");
    expect(parsed).toEqual({
      id: "acme/my-repo",
      reach: "acme",
      parts: { owner: "Acme", repo: "My-Repo" },
    });
    expect(repoId.ofParts(parsed!.parts)).toEqual(parsed);
    expect(repoId.parse("only-one")).toBeNull();
    expect(repoId.parse("a/b/c")).toBeNull();
    expect(repoId.parse("Acme/..")).toBeNull();
  });

  test("preserves case in id when ignoresCase is false while lowercasing reach", () => {
    const repoId = segmentedId({ parts, ignoresCase: false, reach: "owner" });
    const parsed = repoId.parse("Acme/My-Repo");
    expect(parsed).toEqual({
      id: "Acme/My-Repo",
      reach: "acme",
      parts: { owner: "Acme", repo: "My-Repo" },
    });
  });

  test("exposes segmentedId metadata via readSegmentedIdMetadata without polluting enumerable keys", () => {
    const repoId = segmentedId({ parts, ignoresCase: true, reach: "owner" });
    expect(Object.keys(repoId).sort()).toEqual(["ofParts", "parse"]);
    const metadata = readSegmentedIdMetadata(repoId);
    expect(metadata).toBeDefined();
    expect(metadata!.parts.map((part) => part.name)).toEqual(["owner", "repo"]);
    expect(metadata!.ignoresCase).toBe(true);
    expect(metadata!.reach).toBe("owner");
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
