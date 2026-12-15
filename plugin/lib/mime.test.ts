import { expect, test } from "bun:test";
import { guessMime, isMarkdownFile } from "./protocol";

test("guessMime: empty or octet-stream falls back to the extension", () => {
  expect(guessMime("notes.md", "")).toBe("text/markdown");
  expect(guessMime("NOTES.MD", "application/octet-stream")).toBe("text/markdown");
  expect(guessMime("a.markdown", undefined)).toBe("text/markdown");
  expect(guessMime("x.bin", "")).toBe("application/octet-stream");
});
test("guessMime keeps a real type", () => {
  expect(guessMime("notes.md", "text/plain")).toBe("text/plain");
  expect(guessMime("a.png", "image/png; charset=x")).toBe("image/png");
});
test("isMarkdownFile", () => {
  expect(isMarkdownFile({ name: "r.md", mime: "application/octet-stream" })).toBe(true);
  expect(isMarkdownFile({ name: "r.txt", mime: "text/plain" })).toBe(false);
});
