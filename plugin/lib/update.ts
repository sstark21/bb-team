// Self-update of the team plugin, to the version the room server serves.
//
// - Target: `pluginVersion` from the room's server info, the plugin archive the
//   server ships (GET /api/plugin.tar.gz). Not "whatever main has": main may be
//   ahead of the deployed server.
// - How, by install source (bb.sdk.plugins.getSource):
//   - archive: a path install outside a git checkout (an unpacked server archive,
//     or a release this updater installed). The archive is unpacked into
//     ~/.bb/team-plugin/releases/<version>-<time>/ and the plugin moves there:
//     bb installs a local path over another local path and keeps settings, data
//     and secrets. git ↔ path moves need a removal, which deletes the plugin's
//     data, so a path install never becomes a git install.
//   - git: `bb plugin update` of the tracked ref (main), only when the release it
//     would install is not newer than the server's version.
//   - dev: a path inside a git checkout (the owner's working copy): never touched,
//     the page says "git pull, bb plugin reload team".
// - Installing over itself replaces this plugin generation. Before starting, the
//   updater writes what it expects ("update:pending"); the next generation (or this
//   one, if bb rolled back) reads it and reports success or the error.
// - Automatic updates (on by default) wait while a post or an agent call is in
//   progress, and do not retry a version that failed.
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { z } from "zod";

export type SourceKind = "archive" | "git" | "dev" | "other";
export type InstallSource = { kind: SourceKind; display: string; path: string | null };
export type GitCandidate = { version: string; label: string } | null;
export type JobState = { state: "running" } | { state: "ok" } | { state: "failed"; error: string } | { state: "unknown" };

/** Hours between checks of a git source (an archive source needs no check: the server says its version on connect). */
export const GIT_CHECK_MS = 6 * 3600_000;
/** How long a started update may take before the updater gives up on it. */
export const UPDATE_TIMEOUT_MS = 15 * 60_000;
const POLL_MS = 2_000;
/** A job that finished while this (old) generation keeps running this long was rolled back. */
const OK_GRACE_MS = 60_000;

export const updateViewSchema = z.object({
  installed: z.string(),
  /** The version the room serves; null when the server does not name one (before server 0.6.1). */
  recommended: z.string().nullable(),
  source: z.enum(["archive", "git", "dev", "other"]),
  state: z.enum(["current", "available", "updating", "dev", "waiting", "unknown", "unsupported"]),
  target: z.string().nullable(),
  /** One line for people: why there is no update, what to do by hand. */
  note: z.string().nullable(),
  auto: z.boolean(),
  /** An update was asked for while the plugin was busy; it starts when it is free. */
  queued: z.boolean(),
  /** The last finished update, until dismissed. */
  result: z.object({ ok: z.boolean(), text: z.string(), at: z.number() }).nullable(),
});
export type UpdateView = z.infer<typeof updateViewSchema>;

/** Numeric x.y.z comparison; anything that is not a version sorts lowest. */
export function cmpVersion(a: string, b: string): number {
  const p = (v: string) => (/^\d+\.\d+\.\d+$/.test(v) ? v.split(".").map(Number) : [-1, -1, -1]);
  const x = p(a);
  const y = p(b);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i]! - y[i]!;
  return 0;
}

const inside = (child: string, parent: string) => {
  const r = relative(parent, child);
  return r === "" || (!r.startsWith("..") && !r.startsWith(sep) && !/^[a-zA-Z]:/.test(r));
};

/**
 * Which way this install updates. `requested` is bb's requested source
 * (path:/…, git:…, a bare https URL, npm:…, builtin:…).
 */
export function classifySource(requested: string, o: { home: string; managedRoot: string; exists: (p: string) => boolean }): InstallSource {
  if (requested.startsWith("path:") || requested.startsWith("/")) {
    const path = requested.replace(/^path:/, "");
    if (inside(path, o.managedRoot)) return { kind: "archive", display: requested, path };
    // a git checkout (the owner's working copy, a worktree): updating it is git pull
    for (let d = path; d !== o.home && d !== dirname(d); d = dirname(d)) if (o.exists(join(d, ".git"))) return { kind: "dev", display: requested, path };
    return { kind: "archive", display: requested, path };
  }
  if (requested.startsWith("git:") || /^https?:\/\//.test(requested)) return { kind: "git", display: requested, path: null };
  return { kind: "other", display: requested, path: null };
}

export type Plan =
  | { state: "current" | "unknown" | "unsupported" | "waiting"; note: string | null }
  | { state: "dev"; target: string; note: string }
  | { state: "available"; target: string; via: "archive" | "git"; expected: string | null };

/** What to offer, from the installed version, the server's version and (for git) what bb would install. */
export function plan(i: { installed: string; recommended: string | null | undefined; source: InstallSource; git?: GitCandidate }): Plan {
  const rec = i.recommended ?? null;
  if (!rec) return { state: "unknown", note: "сервер комнаты не сообщает версию плагина (сервер старше 0.6.1)" };
  if (cmpVersion(rec, i.installed) <= 0) return { state: "current", note: null };
  switch (i.source.kind) {
    case "dev":
      return { state: "dev", target: rec, note: `dev-установка (${i.source.path}): на сервере ${rec} — git pull в этой папке и bb plugin reload team` };
    case "other":
      return { state: "unsupported", note: `плагин установлен из ${i.source.display}: на сервере ${rec}, обновите вручную` };
    case "archive":
      return { state: "available", target: rec, via: "archive", expected: null };
    case "git": {
      const c = i.git;
      if (!c || cmpVersion(c.label, i.installed) <= 0) return { state: "waiting", note: `на сервере ${rec}, в репозитории плагина его ещё нет` };
      // main is ahead of the deployed server: wait for the deploy
      if (cmpVersion(c.label, rec) > 0) return { state: "waiting", note: `в репозитории уже ${c.label}, а сервер комнаты ещё на ${rec}: обновлю после его обновления` };
      return { state: "available", target: c.label, via: "git", expected: c.version };
    }
  }
}

/** Release directories of the updater other than `keep`, oldest first, minus the newest one (kept for a rollback). */
export function releasesToPrune(names: string[], keep: string | null): string[] {
  const stamp = (n: string) => Number(n.split("-").at(-1)) || 0;
  const others = names.filter((n) => n !== keep).sort((a, b) => stamp(a) - stamp(b));
  return others.slice(0, Math.max(0, others.length - 1));
}

type Pending = { via: "archive" | "git"; jobId: string | null; from: string; to: string; dir: string | null; at: number };
type Result = { ok: boolean; text: string; at: number };
type Kv = { get<T>(key: string): Promise<T | undefined>; set(key: string, value: unknown): Promise<void> };

export type UpdaterDeps = {
  installed: string;
  /** package.json "name": an archive of another package is refused. */
  packageName: string;
  /** ~/.bb/team-plugin: archive installs (the legacy unpacked one and the releases). */
  managedRoot: string;
  home: string;
  kv: Kv;
  /** bb's requested source of this plugin. */
  source(): Promise<string>;
  recommended(): string | null | undefined;
  gitCheck(): Promise<GitCandidate>;
  gitUpdate(expected: string): Promise<{ jobId: string }>;
  gitJob(jobId: string): Promise<JobState>;
  download(): Promise<Uint8Array>;
  /** Unpack a .tar.gz into an empty directory. */
  extract(bytes: Uint8Array, dir: string): Promise<void>;
  install(source: string): Promise<{ jobId: string }>;
  installJob(jobId: string): Promise<JobState>;
  /** Why an update must wait now (a post, an agent call starting or answering), or null. */
  busy(): string | null;
  changed(): void;
  log(kind: string, text: string): void;
  now?: () => number;
  exists?: (p: string) => boolean;
  /** How often a started job is polled (tests shorten it). */
  pollMs?: number;
};

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

export class Updater {
  private auto = true;
  private pending: Pending | null = null;
  private result: Result | null = null;
  private failedTarget: string | null = null;
  private git: { candidate: GitCandidate; at: number } | null = null;
  private src: InstallSource | null = null;
  private queued = false;
  private applying = false;
  private poll: ReturnType<typeof setInterval> | null = null;
  private okSince: number | null = null;
  private stopped = false;
  private readonly now: () => number;
  private readonly exists: (p: string) => boolean;

  constructor(private readonly d: UpdaterDeps) {
    this.now = d.now ?? Date.now;
    this.exists = d.exists ?? existsSync;
  }

  private get releasesRoot() {
    return join(this.d.managedRoot, "releases");
  }

  /** Load saved state and settle an update a previous generation started. */
  async start(): Promise<void> {
    this.auto = (await this.d.kv.get<boolean>("update:auto")) ?? true;
    this.result = (await this.d.kv.get<Result>("update:result")) ?? null;
    this.failedTarget = (await this.d.kv.get<string>("update:failedTarget")) ?? null;
    this.git = (await this.d.kv.get<{ candidate: GitCandidate; at: number }>("update:git")) ?? null;
    this.pending = (await this.d.kv.get<Pending>("update:pending")) ?? null;
    try {
      this.src = classifySource(await this.d.source(), { home: this.d.home, managedRoot: this.d.managedRoot, exists: this.exists });
    } catch (e) {
      this.d.log("update", `install source unknown: ${errText(e)}`);
    }
    const p = this.pending;
    if (!p) return;
    if (this.d.installed === p.to) {
      await this.finish(true, `Плагин обновлён: ${p.from} → ${p.to}`);
      this.prune();
    } else this.watch();
  }

  stop() {
    this.stopped = true;
    if (this.poll) clearInterval(this.poll);
    this.poll = null;
  }

  private current(): Plan {
    if (!this.src) return { state: "unknown", note: "не удалось узнать, откуда установлен плагин" };
    return plan({ installed: this.d.installed, recommended: this.d.recommended(), source: this.src, git: this.git?.candidate });
  }

  view(): UpdateView {
    const p = this.current();
    const updating = !!this.pending || this.applying;
    return {
      installed: this.d.installed,
      recommended: this.d.recommended() ?? null,
      source: this.src?.kind ?? "other",
      state: updating ? "updating" : p.state,
      target: this.pending?.to ?? ("target" in p ? p.target : null),
      note: p.state === "available" ? (this.failedTarget === p.target ? `обновление до ${p.target} уже не удалось; автоматически повторять не буду` : null) : p.note,
      auto: this.auto,
      queued: this.queued,
      result: this.result,
    };
  }

  async setAuto(on: boolean) {
    this.auto = on;
    await this.d.kv.set("update:auto", on);
    this.d.changed();
  }

  async dismiss() {
    this.result = null;
    await this.d.kv.set("update:result", null);
    this.d.changed();
  }

  /** Ask bb what a git source would install (network); at most every GIT_CHECK_MS unless forced. */
  async check(force = false): Promise<UpdateView> {
    if (this.src?.kind === "git" && (force || !this.git || this.now() - this.git.at > GIT_CHECK_MS)) {
      try {
        this.git = { candidate: await this.d.gitCheck(), at: this.now() };
        await this.d.kv.set("update:git", this.git);
        this.d.changed();
      } catch (e) {
        this.d.log("update", `check failed: ${errText(e)}`);
        if (force) throw e;
      }
    }
    return this.view();
  }

  /** Once a minute: an automatic or queued update when there is one and nothing is in progress. */
  async tick(): Promise<void> {
    if (this.stopped || this.pending || this.applying) return;
    await this.check();
    const p = this.current();
    if (p.state !== "available") {
      this.queued = false;
      return;
    }
    const wanted = this.queued || (this.auto && this.failedTarget !== p.target);
    if (!wanted || this.d.busy()) return;
    this.queued = false;
    await this.run(p).catch(() => {});
  }

  /** The «Обновить» button and `bb team update --now`. */
  async apply(): Promise<string> {
    if (this.pending || this.applying) return `уже обновляю до ${this.pending?.to ?? "новой версии"}`;
    await this.check(this.src?.kind === "git");
    const p = this.current();
    if (p.state !== "available") return p.state === "current" ? `уже последняя версия (${this.d.installed})` : (p.note ?? "обновлять нечего");
    const busy = this.d.busy();
    if (busy) {
      this.queued = true;
      this.d.changed();
      return `${busy}: обновлю до ${p.target}, как только закончится`;
    }
    await this.run(p);
    return `обновляю до ${p.target}: плагин перезапустится`;
  }

  private async run(p: Extract<Plan, { state: "available" }>) {
    this.applying = true;
    this.d.changed();
    let dir: string | null = null;
    try {
      const pending: Pending = { via: p.via, jobId: null, from: this.d.installed, to: p.target, dir: null, at: this.now() };
      if (p.via === "archive") {
        dir = join(this.releasesRoot, `${p.target}-${this.now()}`);
        mkdirSync(dir, { recursive: true });
        await this.d.extract(await this.d.download(), dir);
        this.verify(join(dir, "plugin"), p.target);
        pending.dir = dir;
        // written before the install: it replaces this generation, the next one reads it
        await this.save((this.pending = pending));
        pending.jobId = (await this.d.install(`path:${join(dir, "plugin")}`)).jobId;
      } else {
        await this.save((this.pending = pending));
        pending.jobId = (await this.d.gitUpdate(p.expected!)).jobId;
      }
      await this.save(pending);
      this.d.log("update", `started ${p.via} update ${pending.from} → ${pending.to} (job ${pending.jobId})`);
      this.watch();
    } catch (e) {
      if (dir && !this.pending?.jobId) rmSync(dir, { recursive: true, force: true });
      await this.finish(false, `Не удалось обновить до ${p.target}: ${errText(e)}`, p.target);
      throw e;
    } finally {
      this.applying = false;
      this.d.changed();
    }
  }

  /** The unpacked archive is this plugin at the version the server named, with its dependencies. */
  private verify(root: string, version: string) {
    let pkg: { name?: unknown; version?: unknown };
    try {
      pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    } catch {
      throw new Error("в архиве сервера нет plugin/package.json");
    }
    if (pkg.name !== this.d.packageName) throw new Error(`в архиве сервера другой пакет: ${String(pkg.name)}`);
    if (pkg.version !== version) throw new Error(`в архиве сервера версия ${String(pkg.version)}, а сервер называет ${version}`);
    if (!this.exists(join(root, "server.ts")) || !this.exists(join(root, "node_modules", "zod", "package.json"))) throw new Error("архив сервера неполный (нет server.ts или зависимостей)");
  }

  /** Follow the started job: success is confirmed by the next generation; a failure or rollback is reported here. */
  private watch() {
    if (this.poll || this.stopped) return;
    const step = async () => {
      const p = this.pending;
      if (!p || this.stopped) return this.stopWatch();
      const job: JobState = p.jobId ? await (p.via === "archive" ? this.d.installJob(p.jobId) : this.d.gitJob(p.jobId)).catch((): JobState => ({ state: "unknown" })) : { state: "unknown" };
      const late = this.now() - p.at > UPDATE_TIMEOUT_MS;
      if (job.state === "failed") return this.fail(p, job.error);
      // Finished, and this generation still runs a minute later: bb kept or restored the old version.
      // (A successful update tears this generation down, which stops this poll.)
      if (job.state === "ok") {
        this.okSince ??= this.now();
        if (this.now() - this.okSince > OK_GRACE_MS) return this.fail(p, "bb не запустил новую версию и вернул прежнюю (bb plugin logs team)");
        return;
      }
      if (late && job.state !== "running") return this.fail(p, "обновление не подтвердилось (bb plugin logs team)");
    };
    this.poll = setInterval(() => void step().catch((e) => this.d.log("update", `watch: ${errText(e)}`)), this.d.pollMs ?? POLL_MS);
  }

  private stopWatch() {
    if (this.poll) clearInterval(this.poll);
    this.poll = null;
    this.okSince = null;
  }

  private async fail(p: Pending, error: string) {
    this.stopWatch();
    // never delete the directory this generation runs from
    if (p.dir && !(this.src?.path && inside(this.src.path, p.dir))) rmSync(p.dir, { recursive: true, force: true });
    await this.finish(false, `Не удалось обновить до ${p.to}: ${error}`, p.to);
  }

  private async finish(ok: boolean, text: string, failedTarget?: string) {
    this.d.log("update", text);
    this.pending = null;
    await this.save(null);
    this.result = { ok, text, at: this.now() };
    await this.d.kv.set("update:result", this.result);
    if (!ok && failedTarget) {
      this.failedTarget = failedTarget;
      await this.d.kv.set("update:failedTarget", failedTarget);
    }
    this.d.changed();
  }

  private save(p: Pending | null) {
    return this.d.kv.set("update:pending", p);
  }

  /** Old releases of the updater: keep the running one and the one before it. */
  private prune() {
    if (this.src?.kind !== "archive" || !this.src.path || !inside(this.src.path, this.releasesRoot)) return;
    const running = relative(this.releasesRoot, this.src.path).split(sep)[0] ?? null;
    let names: string[];
    try {
      names = readdirSync(this.releasesRoot);
    } catch {
      return;
    }
    for (const n of releasesToPrune(names, running)) rmSync(join(this.releasesRoot, n), { recursive: true, force: true });
  }
}
