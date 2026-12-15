import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { guestCopies } from "./guest";
import { defaultPrTitle, githubRepo, prBranch } from "./pr";

const guardSource = () => readFileSync(join(import.meta.dir, "..", "guard", "guard.cjs"), "utf8");
let dir: string;
let source: string;
let remote: string;
let copy: string;
const guests = () => guestCopies(join(dir, "guests"), guardSource);
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, "-c", "user.email=t@t", "-c", "user.name=t", ...args]).toString().trim();
const author = { name: "Owner", email: "owner@example.com" };

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "team-pr-"));
  remote = join(dir, "remote.git");
  git(dir, "init", "-q", "--bare", "-b", "main", remote);
  source = join(dir, "project");
  mkdirSync(source);
  git(source, "init", "-q", "-b", "main");
  writeFileSync(join(source, "a.txt"), "one\n");
  writeFileSync(join(source, "CLAUDE.md"), "rules @~/secret.md\n");
  git(source, "add", "-A");
  git(source, "commit", "-qm", "init");
  copy = await guests().prepare("c1", source);
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("guest patch to PR", () => {
  test("no changes: the patch is empty", async () => {
    const p = await guests().diff("c1");
    expect(p.empty).toBe(true);
    await expect(guests().publish("c1", { hash: p.hash, branch: "team/x", message: "m", remote, author })).rejects.toThrow("нет изменений");
  });

  test("the diff has the guest's edits, not the plugin's sanitizing or the attachments", async () => {
    writeFileSync(join(copy, "a.txt"), "one\ntwo\n");
    writeFileSync(join(copy, "new.txt"), "fresh\n");
    mkdirSync(join(copy, ".team-attachments"), { recursive: true });
    writeFileSync(join(copy, ".team-attachments", "f-note.txt"), "attached");
    const p = await guests().diff("c1");
    expect(p.empty).toBe(false);
    expect(p.base).toBe("main");
    expect(p.shown).toContain("+two");
    expect(p.shown).toContain("new.txt");
    expect(p.shown).not.toContain("team-attachments");
    expect(p.shown).not.toContain("CLAUDE.md"); // neutralized @import is skip-worktree
    expect(p.stat).toContain("a.txt");
  });

  test("publish refuses a patch that changed after it was shown", async () => {
    const p = await guests().diff("c1");
    writeFileSync(join(copy, "late.txt"), "late\n");
    await expect(guests().publish("c1", { hash: p.hash, branch: "team/late", message: "m", remote, author })).rejects.toThrow("изменился");
    rmSync(join(copy, "late.txt"));
  });

  test("a bad branch name is refused before anything happens", async () => {
    const p = await guests().diff("c1");
    await expect(guests().publish("c1", { hash: p.hash, branch: "--upload-pack=x", message: "m", remote, author })).rejects.toThrow("имя ветки");
  });

  test("a failed push leaves the guest's work in the copy", async () => {
    const p = await guests().diff("c1");
    await expect(guests().publish("c1", { hash: p.hash, branch: "team/fail", message: "m", remote: join(dir, "nope.git"), author })).rejects.toThrow();
    expect(git(copy, "symbolic-ref", "--short", "HEAD")).toBe("main");
    expect(git(copy, "branch", "--list", "team/fail")).toBe("");
    expect((await guests().diff("c1")).hash).toBe(p.hash);
  });

  test("publish commits as the owner, pushes the branch and puts the copy back", async () => {
    const p = await guests().diff("c1");
    const r = await guests().publish("c1", { hash: p.hash, branch: "team/ok", message: "Add two", remote, author });
    expect(r.base).toBe("main");
    expect(git(remote, "log", "-1", "--format=%an <%ae>|%s", "team/ok")).toBe("Owner <owner@example.com>|Add two");
    expect(git(remote, "show", "team/ok:a.txt")).toBe("one\ntwo");
    expect(git(remote, "ls-tree", "-r", "--name-only", "team/ok")).not.toContain("team-attachments");
    expect(git(copy, "symbolic-ref", "--short", "HEAD")).toBe("main");
    expect((await guests().diff("c1")).empty).toBe(true);
  });
});

describe("pr helpers", () => {
  test("github repo from a remote url", () => {
    expect(githubRepo("https://github.com/sstark21/bb-team.git")).toBe("sstark21/bb-team");
    expect(githubRepo("https://tok@github.com/o/r")).toBe("o/r");
    expect(githubRepo("git@github.com:o/r.git")).toBe("o/r");
    expect(githubRepo("https://gitlab.com/o/r.git")).toBeNull();
    expect(githubRepo("https://github.com.evil.io/o/r")).toBeNull();
  });
  test("branch name is safe and tied to the call", () => {
    expect(prBranch("kot", "Fix: the БАГ in a.ts!", "inv_abc123XYZ")).toBe("team/kot-fix-the-in-a-ts-123XYZ");
    expect(prBranch("k o", "!!!", "inv_1")).toMatch(/^team\/ko-inv1$/);
    expect(prBranch("kot", "x", "a")).toMatch(/^[A-Za-z0-9._/-]+$/);
  });
  test("default title is the first line of the answer, not the guest note", () => {
    expect(defaultPrTitle("## Готово\nправил a.txt\n\n_Вызов коллеги: результат — патч_", "kot")).toBe("Готово");
    expect(defaultPrTitle("", "kot")).toBe("Патч от @kot");
  });
});
