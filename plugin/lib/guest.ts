// The working copy of a guest call (a colleague or another agent asked): a
// separate clone, so nothing of the owner's checkout is in it, with hooks that
// load guard/guard.cjs. The guard and the "armed" markers live next to the
// copies, outside what a guest may write.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join, sep } from "node:path";
import { promisify } from "node:util";
import { noFileMentions } from "./agent";

const exec = promisify(execFile);
// No hooks from the person's global core.hooksPath and no LFS downloads: the files come from a repository others write to.
const GIT_SAFE = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false"];
const gitEnv = () => ({ ...process.env, GIT_LFS_SKIP_SMUDGE: "1" });
const git = async (cwd: string, ...args: string[]) => (await exec("git", [...GIT_SAFE, "-C", cwd, ...args], { timeout: 300_000, maxBuffer: 64_000_000, env: gitEnv() })).stdout.trim();

const MAX_FOUND = 20_000;

export type GuestCopies = {
  /** Create the copy if needed, (re)write its hooks, reset the marker. Returns the copy's path. */
  prepare(key: string, source: string): Promise<string>;
  /** A guarded copy exists for this conversation. */
  ready(key: string): boolean;
  /** Put a file of the request into the copy (the guest cannot read bb's attachments). Returns its path in the copy. */
  attach(key: string, fileId: string, name: string, bytes: Uint8Array): string;
  /**
   * Search the copy for the guest, which has no shell: `git grep` for a pattern,
   * else the file list. git neither leaves the repository nor follows symlinks.
   */
  find(key: string, pattern?: string, path?: string): Promise<string>;
  /** The hooks ran since the last prepare(): the guard was really on. */
  armed(key: string): boolean;
  /** What the guest changed in the copy, as a patch against the commit the copy started from. */
  diff(key: string): Promise<GuestPatch>;
  /**
   * Commit the patch on a new branch and push it to `remote`, then put the copy back on the branch it
   * started from. Refuses when the copy changed since the owner saw `hash`.
   */
  publish(key: string, o: PublishInput): Promise<{ base: string }>;
};

export type GuestPatch = {
  /** `git diff --stat` of the whole patch. */
  stat: string;
  /** The patch for the owner to read, cut at MAX_SHOWN characters. */
  shown: string;
  truncated: boolean;
  /** sha256 of the whole patch: the owner confirms exactly this. */
  hash: string;
  empty: boolean;
  /** The branch the copy started from (the PR's base). */
  base: string;
};
export type PublishInput = { hash: string; branch: string; message: string; remote: string; author: { name: string; email: string } };

const MAX_SHOWN = 200_000;
const MAX_PATCH = 5_000_000;
/** The copy's own files that are not the guest's work. */
const NOT_THE_WORK = [":(exclude).team-attachments", ":(exclude).claude"];

/** The branch a guest starts from: the remote's default, else main or master, else what is checked out. */
async function defaultBranch(source: string): Promise<string | null> {
  const remote = await git(source, "symbolic-ref", "--short", "refs/remotes/origin/HEAD").catch(() => "");
  for (const name of [remote.replace(/^origin\//, ""), "main", "master"]) {
    if (name && (await git(source, "show-ref", "--verify", "--quiet", `refs/heads/${name}`).then(() => true, () => false))) return name;
  }
  return null;
}

const fold = (s: string) => s.normalize("NFC").toUpperCase().toLowerCase();
/** Project configuration Claude Code runs or obeys by itself: hooks, settings, MCP servers. */
const CONFIG_NAMES = new Set([".claude", ".mcp.json"]);
const INSTRUCTION_NAMES = new Set(["claude.md", "claude.local.md", "agents.md"]);

/**
 * Take out of the copy what the committed repository could run or load without a
 * tool call, past the guard: `.claude/` and `.mcp.json` (any letter case),
 * symlinks leaving the copy, and `@imports` in CLAUDE.md and AGENTS.md files. The paths are
 * marked skip-worktree, so the guest's diff does not delete them for the owner.
 */
async function sanitize(dir: string): Promise<void> {
  for (const name of readdirSync(dir)) if (CONFIG_NAMES.has(fold(name))) rmSync(join(dir, name), { recursive: true, force: true });
  const root = realpathSync(dir);
  const skip: string[] = [];
  const entries = (await git(dir, "ls-files", "-z", "-s")).split("\0").filter(Boolean);
  const paths = entries.map((e) => e.slice(e.indexOf("\t") + 1));
  const tracked = new Set(paths);
  const neutralize = (path: string) => {
    const file = join(dir, path);
    if (!tracked.has(path) || !lstatSync(file, { throwIfNoEntry: false })?.isFile()) return;
    const text = readFileSync(file, "utf8");
    if (noFileMentions(text) === text) return;
    writeFileSync(file, noFileMentions(text));
    skip.push(path);
  };
  for (const [i, entry] of entries.entries()) {
    const path = paths[i]!;
    const parts = path.split("/");
    const config = parts.findIndex((p) => CONFIG_NAMES.has(fold(p)));
    const file = join(dir, path);
    const instructions = INSTRUCTION_NAMES.has(fold(parts.at(-1)!));
    if (config >= 0) {
      rmSync(join(dir, ...parts.slice(0, config + 1)), { recursive: true, force: true });
      skip.push(path);
    } else if (entry.startsWith("120000")) {
      let target: string | null = null;
      try {
        target = realpathSync(file);
      } catch {}
      if (target === null || !target.startsWith(root + sep)) {
        rmSync(file, { force: true });
        skip.push(path);
      } else if (instructions) neutralize(target.slice(root.length + 1));
    } else if (instructions) neutralize(path);
  }
  if (!skip.length) return;
  await new Promise<void>((ok, fail) => {
    const child = execFile("git", [...GIT_SAFE, "-C", dir, "update-index", "--skip-worktree", "-z", "--stdin"], { timeout: 60_000 }, (e) => (e ? fail(e) : ok()));
    child.stdin!.end(skip.map((p) => `${p}\0`).join(""));
  });
}

const quoted = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

export function guestCopies(root: string, guardSource: () => string): GuestCopies {
  const id = (key: string) => createHash("sha256").update(key).digest("hex").slice(0, 16);
  const copy = (key: string) => join(root, id(key));
  const marker = (key: string) => join(root, `${id(key)}.armed`);
  const settings = (key: string) => join(copy(key), ".claude", "settings.local.json");

  async function patchOf(key: string): Promise<GuestPatch & { full: string }> {
    const dir = copy(key);
    if (!existsSync(join(dir, ".git"))) throw new Error("рабочей копии этого вызова нет");
    // The copy is the guest's own clone: staging in it changes nothing of the owner's. skip-worktree
    // paths (sanitize) are never staged, so what the plugin removed or neutralized is not in the patch.
    await git(dir, "add", "-A", "--", ".", ...NOT_THE_WORK);
    const base = await git(dir, "symbolic-ref", "--short", "HEAD").catch(() => "");
    const out = await exec("git", [...GIT_SAFE, "-C", dir, "-c", "core.quotePath=false", "diff", "--cached", "--binary", "--no-ext-diff", "--no-textconv", "HEAD"], { timeout: 60_000, maxBuffer: MAX_PATCH + 1_000_000, env: gitEnv() }).then((r) => r.stdout, (e) => {
      if ((e as { code?: string }).code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") throw new Error("патч больше 5 МБ: слишком большой для PR одним кликом");
      throw e;
    });
    const stat = out ? await git(dir, "diff", "--cached", "--stat", "--no-ext-diff", "HEAD") : "";
    return { full: out, stat, shown: out.slice(0, MAX_SHOWN), truncated: out.length > MAX_SHOWN, hash: createHash("sha256").update(out).digest("hex"), empty: !out.trim(), base };
  }

  return {
    async diff(key) {
      const { full: _full, ...p } = await patchOf(key);
      return p;
    },
    async publish(key, o) {
      const dir = copy(key);
      const p = await patchOf(key);
      if (p.empty) throw new Error("в копии нет изменений");
      if (p.hash !== o.hash) throw new Error("патч изменился после того, как вы его просмотрели: откройте diff заново");
      if (!p.base) throw new Error("копия не на ветке: нечего брать за основу PR");
      if (!/^[A-Za-z0-9._\/-]+$/.test(o.branch) || o.branch.startsWith("-")) throw new Error("недопустимое имя ветки");
      await git(dir, "checkout", "-q", "-b", o.branch);
      try {
        await git(dir, "-c", `user.name=${o.author.name}`, "-c", `user.email=${o.author.email}`, "commit", "-q", "--no-verify", "--no-gpg-sign", "-m", o.message);
        // a plain push, never forced: an existing branch of that name is refused by the remote
        await git(dir, "push", "--", o.remote, `refs/heads/${o.branch}:refs/heads/${o.branch}`);
      } catch (e) {
        // the guest's work stays in the copy as it was: undo the commit, go back, drop the branch
        await git(dir, "reset", "-q", "--soft", p.base).catch(() => {});
        await git(dir, "checkout", "-q", p.base).catch(() => {});
        await git(dir, "branch", "-q", "-D", o.branch).catch(() => {});
        throw e;
      }
      // pushed: the copy goes back to the branch it started from, clean
      await git(dir, "checkout", "-q", p.base);
      await git(dir, "reset", "-q", "--hard", "HEAD");
      return { base: p.base };
    },
    async prepare(key, source) {
      mkdirSync(root, { recursive: true, mode: 0o700 });
      const guard = join(root, "guard.cjs");
      writeFileSync(guard, guardSource());
      const dir = copy(key);
      if (!existsSync(join(dir, ".git"))) {
        rmSync(dir, { recursive: true, force: true });
        const branch = await defaultBranch(source);
        await exec("git", [...GIT_SAFE, "clone", "--no-local", "--single-branch", "--no-tags", ...(branch ? ["--branch", branch] : []), source, dir], { timeout: 300_000, env: gitEnv() });
        await git(dir, "remote", "remove", "origin");
        appendFileSync(join(dir, ".git", "info", "exclude"), "\n.claude/settings.local.json\n");
      }
      // Every time: the copy's .claude/ holds only the settings written below.
      await sanitize(dir);
      mkdirSync(join(dir, ".claude"), { recursive: true });
      // `|| exit 2`: a guard that cannot run blocks the tool instead of letting it through.
      // This process's own runtime: no `node` on PATH is needed (the variable makes Electron act as node).
      const hooks = [{ type: "command", command: `ELECTRON_RUN_AS_NODE=1 ${quoted(process.execPath)} ${quoted(guard)} ${quoted(dir)} ${quoted(marker(key))} || exit 2` }];
      // Local settings win over the person's own: hooks stay on, and the dangerous tools are
      // denied by permission rules too, which do not depend on hooks.
      const guarded = {
        disableAllHooks: false,
        permissions: { deny: ["Bash", "WebFetch", "WebSearch", "Agent", "Task"] },
        hooks: { SessionStart: [{ hooks }], UserPromptSubmit: [{ hooks }], PreToolUse: [{ matcher: "*", hooks }] },
      };
      writeFileSync(settings(key), JSON.stringify(guarded, null, 2));
      rmSync(marker(key), { force: true });
      return dir;
    },
    attach(key, fileId, name, bytes) {
      // The id prefix keeps a colleague's CLAUDE.md or AGENTS.md from being loaded as instructions,
      // and two files of one name from overwriting each other.
      const clean = (s: string) => s.replace(/[^\p{L}\p{N}._-]+/gu, "_");
      const rel = join(".team-attachments", `${clean(fileId)}-${clean(name).slice(-100)}`);
      const dir = join(copy(key), ".team-attachments");
      if (lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink()) rmSync(dir);
      mkdirSync(dir, { recursive: true });
      const file = join(copy(key), rel);
      rmSync(file, { force: true });
      writeFileSync(file, bytes);
      return rel;
    },
    async find(key, pattern, path) {
      const spec = path ? ["--", path] : [];
      const args = pattern ? ["grep", "-nIE", "--untracked", "-e", pattern, ...spec] : ["ls-files", "--cached", "--others", "--exclude-standard", ...spec];
      let out: string;
      try {
        out = (await exec("git", [...GIT_SAFE, "-C", copy(key), "-c", "core.quotePath=false", ...args], { timeout: 30_000, maxBuffer: 8_000_000 })).stdout;
      } catch (e) {
        if ((e as { code?: unknown }).code === 1) return "ничего не найдено"; // git grep without a match
        // git names the copy's full path, which holds the owner's user name
        throw new Error((e instanceof Error ? e.message : String(e)).split(copy(key)).join("."));
      }
      return out.length > MAX_FOUND ? `${out.slice(0, MAX_FOUND)}\n… (обрезано, уточните pattern или path)` : out || "ничего не найдено";
    },
    ready: (key) => existsSync(settings(key)),
    armed: (key) => existsSync(marker(key)),
  };
}
