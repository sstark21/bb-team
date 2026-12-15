import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { classifySource, cmpVersion, plan, releasesToPrune, Updater, type GitCandidate, type InstallSource, type JobState, type UpdaterDeps } from "./update";

test("versions compare numerically; anything else sorts lowest", () => {
  expect(cmpVersion("0.10.0", "0.9.9")).toBeGreaterThan(0);
  expect(cmpVersion("0.6.1", "0.6.1")).toBe(0);
  expect(cmpVersion("main", "0.0.1")).toBeLessThan(0);
});

describe("install source", () => {
  const home = "/Users/k";
  const managedRoot = "/Users/k/.bb/team-plugin";
  const gits = new Set(["/Users/k/work/bb-team/.git", "/Users/k/.bb/.git", "/Users/k/.git"]);
  const kind = (s: string) => classifySource(s, { home, managedRoot, exists: (p) => gits.has(p) }).kind;

  test("a path inside a git checkout is a dev install and is never updated by the plugin", () => {
    expect(kind("path:/Users/k/work/bb-team/plugin")).toBe("dev");
  });
  test("the unpacked server archive and the updater's releases are archive installs, even if ~/.bb or ~ is a git repo", () => {
    expect(kind("path:/Users/k/.bb/team-plugin/plugin")).toBe("archive");
    expect(kind("path:/Users/k/.bb/team-plugin/releases/0.7.0-1/plugin")).toBe("archive");
    expect(kind("path:/Users/k/Downloads/plugin")).toBe("archive"); // the walk stops below the home directory
  });
  test("git and bare repository URLs update through bb; npm and others are left alone", () => {
    expect(kind("git:https://github.com/sstark21/bb-team.git@main")).toBe("git");
    expect(kind("https://github.com/sstark21/bb-team")).toBe("git");
    expect(kind("npm:bb-plugin-team@1")).toBe("other");
  });
});

describe("plan", () => {
  const archive: InstallSource = { kind: "archive", display: "path:/x", path: "/x" };
  const git: InstallSource = { kind: "git", display: "git:…@main", path: null };
  const dev: InstallSource = { kind: "dev", display: "path:/w/plugin", path: "/w/plugin" };
  test("an old server names no version: nothing is offered", () => {
    expect(plan({ installed: "0.6.1", recommended: undefined, source: archive }).state).toBe("unknown");
  });
  test("the plugin at or ahead of the server: current", () => {
    expect(plan({ installed: "0.7.0", recommended: "0.7.0", source: archive }).state).toBe("current");
    expect(plan({ installed: "0.8.0", recommended: "0.7.0", source: git }).state).toBe("current");
  });
  test("archive: the server's version", () => {
    expect(plan({ installed: "0.6.1", recommended: "0.7.0", source: archive })).toEqual({ state: "available", target: "0.7.0", via: "archive", expected: null });
  });
  test("git: main ahead of the deployed server waits for the deploy; main at the server's version updates", () => {
    const ahead: GitCandidate = { version: "sha-ahead", label: "0.8.0" };
    expect(plan({ installed: "0.6.1", recommended: "0.7.0", source: git, git: ahead }).state).toBe("waiting");
    expect(plan({ installed: "0.6.1", recommended: "0.7.0", source: git, git: null }).state).toBe("waiting");
    expect(plan({ installed: "0.6.1", recommended: "0.7.0", source: git, git: { version: "sha7", label: "0.7.0" } })).toEqual({ state: "available", target: "0.7.0", via: "git", expected: "sha7" });
  });
  test("dev: says what to do by hand", () => {
    const p = plan({ installed: "0.6.1", recommended: "0.7.0", source: dev });
    expect(p.state === "dev" && p.note).toContain("git pull");
  });
});

test("old releases are pruned: the running one and the newest other stay", () => {
  expect(releasesToPrune(["0.6.0-100", "0.7.0-300", "0.6.5-200", "0.8.0-400"], "0.8.0-400")).toEqual(["0.6.0-100", "0.6.5-200"]);
  expect(releasesToPrune(["0.8.0-400"], "0.8.0-400")).toEqual([]);
});

// ------------------------------------------------------------------ the updater with fakes

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "team-update-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

type World = {
  kv: Map<string, unknown>;
  source: string;
  recommended: string | null;
  busy: string | null;
  installs: string[];
  installJob: JobState;
  gitUpdates: string[];
  git: GitCandidate;
  archiveVersion: string;
  now: number;
  logs: string[];
};

function world(over: Partial<World> = {}): World {
  return {
    kv: new Map(),
    source: `path:${join(root, "managed", "plugin")}`,
    recommended: "0.7.0",
    busy: null,
    installs: [],
    installJob: { state: "running" },
    gitUpdates: [],
    git: null,
    archiveVersion: "0.7.0",
    now: 1_000,
    logs: [],
    ...over,
  };
}

function updater(w: World, installed: string) {
  const deps: UpdaterDeps = {
    installed,
    packageName: "bb-plugin-team",
    managedRoot: join(root, "managed"),
    home: root,
    kv: { get: async <T,>(k: string) => w.kv.get(k) as T | undefined, set: async (k, v) => void w.kv.set(k, v) },
    source: async () => w.source,
    recommended: () => w.recommended,
    gitCheck: async () => w.git,
    gitUpdate: async (expected) => (w.gitUpdates.push(expected), { jobId: "upd_1" }),
    gitJob: async () => w.installJob,
    download: async () => new Uint8Array([1]),
    extract: async (_bytes, dir) => {
      const p = join(dir, "plugin");
      mkdirSync(join(p, "node_modules", "zod"), { recursive: true });
      writeFileSync(join(p, "package.json"), JSON.stringify({ name: "bb-plugin-team", version: w.archiveVersion }));
      writeFileSync(join(p, "server.ts"), "");
      writeFileSync(join(p, "node_modules", "zod", "package.json"), "{}");
    },
    install: async (source) => (w.installs.push(source), { jobId: "job_1" }),
    installJob: async () => w.installJob,
    busy: () => w.busy,
    changed: () => {},
    log: (_k, t) => void w.logs.push(t),
    now: () => w.now,
    pollMs: 5,
  };
  return new Updater(deps);
}

const releases = () => (existsSync(join(root, "managed", "releases")) ? readdirSync(join(root, "managed", "releases")) : []);

describe("archive install (path outside a git checkout)", () => {
  test("auto: unpacks the server's archive into a release and moves the plugin there; the next generation reports success", async () => {
    const w = world();
    const u = updater(w, "0.6.1");
    await u.start();
    expect(u.view()).toMatchObject({ state: "available", target: "0.7.0", auto: true, source: "archive" });
    await u.tick();
    expect(w.installs).toHaveLength(1);
    expect(w.installs[0]).toBe(`path:${join(root, "managed", "releases", "0.7.0-1000", "plugin")}`);
    expect(w.kv.get("update:pending")).toMatchObject({ via: "archive", jobId: "job_1", from: "0.6.1", to: "0.7.0" });
    expect(u.view().state).toBe("updating");
    u.stop(); // bb tears this generation down

    // an older release left over from before is pruned once the new one runs
    mkdirSync(join(root, "managed", "releases", "0.6.0-10"), { recursive: true });
    mkdirSync(join(root, "managed", "releases", "0.6.5-20"), { recursive: true });
    const next = updater({ ...w, source: w.installs[0]! }, "0.7.0");
    await next.start();
    expect(next.view()).toMatchObject({ state: "current", result: { ok: true, text: "Плагин обновлён: 0.6.1 → 0.7.0" } });
    expect(w.kv.get("update:pending")).toBeNull();
    expect(releases().sort()).toEqual(["0.6.5-20", "0.7.0-1000"]);
    await next.dismiss();
    expect(next.view().result).toBeNull();
  });

  test("never while a post or an agent call is in progress; the button queues the update until it is free", async () => {
    const w = world({ busy: "агент работает над вызовом" });
    const u = updater(w, "0.6.1");
    await u.start();
    await u.tick();
    expect(w.installs).toHaveLength(0);
    expect(await u.apply()).toContain("как только закончится");
    expect(u.view().queued).toBe(true);
    await u.setAuto(false);
    w.busy = null;
    await u.tick(); // queued by hand: goes even with automatic updates off
    expect(w.installs).toHaveLength(1);
    u.stop();
  });

  test("automatic updates off: only the button updates", async () => {
    const w = world();
    const u = updater(w, "0.6.1");
    await u.start();
    await u.setAuto(false);
    await u.tick();
    expect(w.installs).toHaveLength(0);
    expect(w.kv.get("update:auto")).toBe(false);
    expect(await u.apply()).toContain("обновляю до 0.7.0");
    expect(w.installs).toHaveLength(1);
    u.stop();
  });

  test("a failed install is reported, its release removed, and not retried automatically (the button still can)", async () => {
    const w = world({ installJob: { state: "failed", error: "build failed: app.tsx" } });
    const u = updater(w, "0.6.1");
    await u.start();
    await u.tick();
    await Bun.sleep(30);
    const v = u.view();
    expect(v.state).toBe("available");
    expect(v.result).toMatchObject({ ok: false });
    expect(v.result!.text).toContain("build failed: app.tsx");
    expect(v.note).toContain("повторять не буду");
    expect(releases()).toEqual([]);
    await u.tick();
    expect(w.installs).toHaveLength(1);
    w.installJob = { state: "running" };
    await u.apply();
    expect(w.installs).toHaveLength(2);
    u.stop();
  });

  test("bb finished the job but this old generation keeps running: a rollback, reported after a grace period", async () => {
    const w = world({ installJob: { state: "ok" } });
    const u = updater(w, "0.6.1");
    await u.start();
    await u.tick();
    await Bun.sleep(20);
    expect(u.view().state).toBe("updating"); // a successful update would have stopped this generation by now
    w.now += 61_000;
    await Bun.sleep(20);
    expect(u.view().result?.text).toContain("вернул прежнюю");
    u.stop();
  });

  test("an archive whose version is not the one the server names is refused before anything is installed", async () => {
    const w = world({ archiveVersion: "0.6.9" });
    const u = updater(w, "0.6.1");
    await u.start();
    expect(await u.apply().catch((e: Error) => e.message)).toContain("версия 0.6.9");
    expect(w.installs).toHaveLength(0);
    expect(releases()).toEqual([]);
    expect(u.view().result?.ok).toBe(false);
  });

  test("an old server that names no version: nothing happens", async () => {
    const w = world({ recommended: null });
    const u = updater(w, "0.6.1");
    await u.start();
    await u.tick();
    expect(u.view().state).toBe("unknown");
    expect(w.installs).toHaveLength(0);
  });
});

describe("dev and git installs", () => {
  test("dev (a git checkout): never touched, even with automatic updates on", async () => {
    mkdirSync(join(root, "work", "bb-team", ".git"), { recursive: true });
    const w = world({ source: `path:${join(root, "work", "bb-team", "plugin")}` });
    const u = updater(w, "0.6.1");
    await u.start();
    await u.tick();
    expect(await u.apply()).toContain("git pull");
    expect(w.installs).toHaveLength(0);
    expect(u.view()).toMatchObject({ state: "dev", source: "dev" });
  });

  test("git: not past the server's version; at it, bb updates the reviewed release", async () => {
    const w = world({ source: "git:https://github.com/sstark21/bb-team.git@main", git: { version: "sha8", label: "0.8.0" } });
    const u = updater(w, "0.6.1");
    await u.start();
    await u.tick();
    expect(u.view().state).toBe("waiting");
    expect(w.gitUpdates).toEqual([]);
    w.git = { version: "sha7", label: "0.7.0" };
    await u.check(true);
    await u.tick();
    expect(w.gitUpdates).toEqual(["sha7"]);
    expect(w.kv.get("update:pending")).toMatchObject({ via: "git", jobId: "upd_1", to: "0.7.0" });
    u.stop();
  });

  test("git: the repository is asked at most every few hours unless forced", async () => {
    let asked = 0;
    const w = world({ source: "git:https://github.com/sstark21/bb-team.git@main" });
    const u = updater(w, "0.7.0");
    (u as unknown as { d: UpdaterDeps }).d.gitCheck = async () => (asked++, null);
    await u.start();
    await u.tick();
    await u.tick();
    expect(asked).toBe(1);
    await u.check(true);
    expect(asked).toBe(2);
  });
});
