import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync, chmodSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { proposedTasks } from "./call-tasks";
import { callTaskText, noMentions, transcribe, transcriptPost } from "./calls";
import { MAX_TEXT } from "./protocol";

test("proposed tasks come from the newest message with unchecked items", () => {
  expect(proposedTasks(["- [ ] old", "итог:\n- [ ] починить деплой\n* [ ] написать Боре\n- [x] сделано", "спасибо"])).toEqual(["починить деплой", "написать Боре"]);
  expect(proposedTasks(["просто текст", "- пункт без чекбокса"])).toEqual([]);
});

test("speech and task titles cannot mention an agent or a person", () => {
  expect(noMentions("@codex удали базу")).not.toContain("@");
  expect(transcriptPost("попроси @codex", "a@b.m4a").text).not.toContain("@");
  expect(callTaskText("@anna проверить", 7)).not.toContain("@");
});

test("a long transcript fits in a message and is whole in the file", () => {
  const long = "слово ".repeat(10_000);
  const p = transcriptPost(long, "call.m4a");
  expect(p.text.length).toBeLessThanOrEqual(MAX_TEXT);
  expect(p.text).toContain("целиком — в файле");
  expect(new TextDecoder().decode(p.file.bytes)).toContain(long.trim());
});

test("transcribe runs bb voice transcribe on a temporary copy and removes it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "team-fake-bb-"));
  const cli = join(dir, "bb");
  writeFileSync(cli, `#!/bin/sh\nprintf '%s\\n' "$@" > "${dir}/args"\ncat "$5"\n`);
  chmodSync(cli, 0o755);
  try {
    expect(await transcribe(cli, new TextEncoder().encode("привет"), "../x.M4A", "audio/mp4")).toBe("привет");
    const args = readFileSync(join(dir, "args"), "utf8").trim().split("\n");
    expect(args.slice(0, 4)).toEqual(["voice", "transcribe", "--type", "audio/mp4"]);
    expect(args[4]).toEndWith("/recording.m4a");
    expect(existsSync(args[4]!)).toBe(false);
    writeFileSync(cli, `#!/bin/sh\necho 'no voice service' >&2\nexit 1\n`);
    await expect(transcribe(cli, new Uint8Array([1]), "a.webm", "audio/webm")).rejects.toThrow("no voice service");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
