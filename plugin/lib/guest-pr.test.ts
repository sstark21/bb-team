import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { guestCopies } from "./guest";
import { defaultPrTitle, githubRepo, prBody, prBranch, prPostText } from "./pr";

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
  git(source, "remote", "add", "origin", remote);
  git(source, "push", "-q", "origin", "main");
  copy = await guests().prepare("c1", source);
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("guest patch to PR", () => {
  test("no changes: the patch is empty", async () => {
    const p = await guests().diff("c1");
    expect(p.empty).toBe(true);
    await expect(guests().publish("c1", { hash: p.hash, branch: "team/x", message: "m", remote, source, author })).rejects.toThrow("нет изменений");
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
    await expect(guests().publish("c1", { hash: p.hash, branch: "team/late", message: "m", remote, source, author })).rejects.toThrow("изменился");
    rmSync(join(copy, "late.txt"));
  });

  test("a bad branch name is refused before anything happens", async () => {
    const p = await guests().diff("c1");
    await expect(guests().publish("c1", { hash: p.hash, branch: "--upload-pack=x", message: "m", remote, source, author })).rejects.toThrow("имя ветки");
  });

  test("a failed push leaves the guest's work in the copy", async () => {
    const p = await guests().diff("c1");
    await expect(guests().publish("c1", { hash: p.hash, branch: "team/fail", message: "m", remote: join(dir, "nope.git"), source, author })).rejects.toThrow();
    expect(git(copy, "symbolic-ref", "--short", "HEAD")).toBe("main");
    expect((await guests().diff("c1")).hash).toBe(p.hash);
  });

  test("publish commits as the owner, pushes the branch and puts the copy back", async () => {
    const p = await guests().diff("c1");
    const r = await guests().publish("c1", { hash: p.hash, branch: "team/ok", message: "Add two", remote, source, author });
    expect(r.base).toBe("main");
    expect(git(remote, "log", "-1", "--format=%an <%ae>|%s", "team/ok")).toBe("Owner <owner@example.com>|Add two");
    expect(git(remote, "show", "team/ok:a.txt")).toBe("one\ntwo");
    expect(git(remote, "ls-tree", "-r", "--name-only", "team/ok")).not.toContain("team-attachments");
    expect(git(copy, "symbolic-ref", "--short", "HEAD")).toBe("main");
    // the copy is untouched until settle(): the patch is still there, and so are the index and the tree
    expect((await guests().diff("c1")).empty).toBe(false);
    expect(git(copy, "diff", "--cached", "--name-only")).toBe("");
    expect(git(copy, "diff", "HEAD")).toContain("+two");
    await guests().settle("c1", p.hash, () => true);
    expect((await guests().diff("c1")).empty).toBe(true);
  });

  test("a branch name taken on the remote is a plain message", async () => {
    writeFileSync(join(copy, "again.txt"), "x\n");
    const p = await guests().diff("c1");
    await expect(guests().publish("c1", { hash: p.hash, branch: "team/ok", message: "m", remote, source, author })).rejects.toThrow("уже есть");
    rmSync(join(copy, "again.txt"));
  });

  test("hidden paths and instruction files, at any depth, are never published", async () => {
    mkdirSync(join(copy, "sub"), { recursive: true });
    writeFileSync(join(copy, "sub", "CLAUDE.md"), "@~/x\n");
    writeFileSync(join(copy, ".mcp.json"), "{}");
    const p = await guests().diff("c1");
    expect(p.blocked.sort()).toEqual([".mcp.json", "sub/CLAUDE.md"]);
    await expect(guests().publish("c1", { hash: p.hash, branch: "team/blocked", message: "m", remote, source, author })).rejects.toThrow("скрытые");
    rmSync(join(copy, "sub"), { recursive: true });
    rmSync(join(copy, ".mcp.json"));
  });

  test("a patch too big to read in full is not published", async () => {
    writeFileSync(join(copy, "big.txt"), "x".repeat(250_000));
    const p = await guests().diff("c1");
    expect(p.truncated).toBe(true);
    await expect(guests().publish("c1", { hash: p.hash, branch: "team/big", message: "m", remote, source, author })).rejects.toThrow("целиком");
    rmSync(join(copy, "big.txt"));
  });

  test("commits of the owner's local branch that are not on origin are refused", async () => {
    git(source, "checkout", "-q", "-b", "ahead");
    writeFileSync(join(source, "local.txt"), "unpushed\n");
    git(source, "add", "-A");
    git(source, "commit", "-qm", "unpushed");
    git(source, "branch", "-q", "-f", "main", "ahead");
    git(source, "checkout", "-q", "main");
    const c2 = await guests().prepare("c2", source);
    writeFileSync(join(c2, "b.txt"), "b\n");
    const p = await guests().diff("c2");
    await expect(guests().publish("c2", { hash: p.hash, branch: "team/ahead", message: "m", remote, source, author })).rejects.toThrow("origin/main");
  });

  test("a file git takes for binary is not published, and a renamed hidden file is still seen", async () => {
    writeFileSync(join(copy, "run.js"), Buffer.from([99, 0, 1, 2]));
    let p = await guests().diff("c1");
    expect(p.binary).toEqual(["run.js"]);
    await expect(guests().publish("c1", { hash: p.hash, branch: "team/bin", message: "m", remote, source, author })).rejects.toThrow("бинарные");
    rmSync(join(copy, "run.js"));
    // a tracked hidden file moved to a plain name: the old name is in the list too
    writeFileSync(join(source, ".hidden"), "h\n");
    git(source, "add", "-A");
    git(source, "commit", "-qm", "hidden");
    git(source, "push", "-q", "origin", "main");
    const c3 = await guests().prepare("c3", source);
    execFileSync("git", ["-C", c3, "mv", ".hidden", "plain.txt"]);
    p = await guests().diff("c3");
    expect(p.blocked).toContain(".hidden");
  });

  test("settle leaves a copy alone that is busy or changed after the publish", async () => {
    writeFileSync(join(copy, "s.txt"), "s\n");
    const p = await guests().diff("c1");
    expect(await guests().settle("c1", p.hash, () => false)).toBe(false);
    writeFileSync(join(copy, "s2.txt"), "later\n");
    expect(await guests().settle("c1", p.hash, () => true)).toBe(false);
    expect(readFileSync(join(copy, "s2.txt"), "utf8")).toBe("later\n");
    const q = await guests().diff("c1");
    expect(await guests().settle("c1", q.hash, () => true)).toBe(true);
    expect((await guests().diff("c1")).empty).toBe(true);
  });

  test("the copy's own index is not touched by the preview", async () => {
    expect(git(copy, "status", "--porcelain")).not.toContain("A ");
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
  test("the thread note does not mention the agent (an @ would call it)", () => {
    const text = prPostText("kot", "https://github.com/o/r/pull/1");
    expect(text).not.toContain("@");
    expect(prBody({ agent: "kot", owner: "A", requester: null, channel: "g", rootId: 1, stat: "a ```x``` b" })).not.toMatch(/```x```/);
  });
  test("default title is the first line of the answer, not the guest note", () => {
    expect(defaultPrTitle("## Готово\nправил a.txt\n\n_Вызов коллеги: результат — патч_", "kot")).toBe("Готово");
    expect(defaultPrTitle("", "kot")).toBe("Патч от @kot");
  });
});
