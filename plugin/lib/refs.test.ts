import { expect, test } from "bun:test";
import { findRefs, parseRefKey } from "./refs";

const keys = (t: string, teams: string[] = []) => findRefs(t, new Set(teams)).map((r) => r.key);

test("GitHub URLs: pull, issue, commit; trailing parts and .git are fine", () => {
  expect(
    keys(
      "см https://github.com/SStark21/bb-team/pull/12/files и https://github.com/sstark21/bb-team/issues/3#issuecomment-1, коммит https://github.com/sstark21/bb-team/commit/029326bxyz",
    ),
  ).toEqual(["gh:sstark21/bb-team#12", "gh:sstark21/bb-team#3"]); // 029326bxyz is not a sha
  expect(keys("https://github.com/a/b/commit/029326b")).toEqual(["gh:a/b@029326b"]);
  const [pr] = findRefs("https://github.com/o/r/pull/7");
  expect(pr).toMatchObject({ kind: "github", hint: "pull", number: 7 });
});

test("owner/repo#123 short form, not inside URLs or paths", () => {
  expect(keys("поправил sstark21/bb-team#45, см. (kot/web#2).")).toEqual(["gh:sstark21/bb-team#45", "gh:kot/web#2"]);
  expect(keys("https://example.com/a/b#3 ./src/x#1 /a/b#2")).toEqual([]);
  // one PR mentioned twice counts once
  expect(keys("o/r#1 и https://github.com/o/r/pull/1")).toEqual(["gh:o/r#1"]);
});

test("Linear: URLs always, bare keys only for known teams; versions and code blocks are skipped", () => {
  expect(keys("https://linear.app/kot/issue/FE-123/slug")).toEqual(["lin:FE-123"]);
  expect(keys("FE-12 и BE-3, UTF-8, ISO-9001", ["FE"])).toEqual(["lin:FE-12"]);
  expect(keys("FE-12", [])).toEqual([]);
  expect(keys("v FE-1.2 and path/FE-3 and FE-4x", ["FE"])).toEqual([]);
  expect(keys("```\nFE-1 o/r#2\n```\nFE-2", ["FE"])).toEqual(["lin:FE-2"]);
  expect(keys("FE-007", ["FE"])).toEqual(["lin:FE-7"]);
});

test("at most 5 refs per message, in order", () => {
  expect(keys("FE-1 FE-2 FE-3 FE-4 FE-5 FE-6", ["FE"])).toEqual(["lin:FE-1", "lin:FE-2", "lin:FE-3", "lin:FE-4", "lin:FE-5"]);
});

test("keys round-trip; junk keys are refused", () => {
  for (const k of ["gh:o/r#1", "gh:o/r.js@abcdef1", "lin:FE-9"]) expect(parseRefKey(k)?.key).toBe(k);
  expect(parseRefKey("gh:../x#1")).toBeNull();
  expect(parseRefKey("lin:fe-1")).toBeNull();
  expect(parseRefKey("http://x")).toBeNull();
});
