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
//   progress, and do not retry a version whose install failed. A download that
//   failed (network) is retried after RETRY_MS.
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { gunzipSync } from "node:zlib";
import { z } from "zod";
import type { BusyReason } from "./runs";

export type SourceKind = "archive" | "git" | "dev" | "other";
export type InstallSource = { kind: SourceKind; display: string; path: string | null };
export type GitCandidate = { version: string; label: string } | null;
export type JobState = { state: "running" } | { state: "ok" } | { state: "failed"; error: string } | { state: "unknown" };

/** Between checks of a git source (an archive source needs no check: the server says its version on connect). */
export const GIT_CHECK_MS = 6 * 3600_000;
/** After a failed download (network, the room restarting) the next automatic try waits this long. */
export const RETRY_MS = 10 * 60_000;
/** How long a started update may take before the updater gives up on it. */
export const UPDATE_TIMEOUT_MS = 15 * 60_000;
const POLL_MS = 2_000;
/** A job that finished while this (old) generation keeps running this long was rolled back. */
const OK_GRACE_MS = 60_000;

export const UPDATE_ACTIONS = ["check", "apply", "auto-on", "auto-off", "dismiss"] as const;
export type UpdateAction = (typeof UPDATE_ACTIONS)[number];
export type UpdateBusy = BusyReason;
const BUSY_TEXT: Record<UpdateBusy, string> = {
  sending: "отправляется сообщение",
  claiming: "запускается вызов агента",
  starting: "запускается вызов агента",
  running: "агент работает над вызовом",
  replying: "агент отправляет ответ",
};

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

const realOrSame = (p: string) => {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
};

/**
 * Which way this install updates. `requested` is bb's requested source
 * (path:/…, path:~/…, git:…, a bare https URL, npm:…, builtin:…). Paths are
 * compared after `~` and symbolic links are resolved: a link into a checkout is dev.
 */
export function classifySource(requested: string, o: { home: string; managedRoot: string; exists: (p: string) => boolean; realpath?: (p: string) => string }): InstallSource {
  const real = o.realpath ?? realOrSame;
  if (requested.startsWith("path:") || requested.startsWith("/") || requested.startsWith("~")) {
    const raw = requested.replace(/^path:/, "");
    const path = real(raw === "~" ? o.home : raw.startsWith("~/") ? join(o.home, raw.slice(2)) : raw);
    const home = real(o.home);
    if (inside(path, real(o.managedRoot))) return { kind: "archive", display: requested, path };
    // a git checkout (the owner's working copy, a worktree): updating it is git pull
    for (let d = path; d !== home && d !== dirname(d); d = dirname(d)) if (o.exists(join(d, ".git"))) return { kind: "dev", display: requested, path };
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

/**
 * Why a .tar.gz must not be unpacked, or null. Only regular files and directories
 * under plugin/, relative, without `..`: no links (symbolic or hard), devices or
 * fifos. Reads the ustar headers itself (pax and GNU long names included), so the
 * check does not depend on what the local tar refuses by default.
 */
export function unsafeArchive(gz: Uint8Array): string | null {
  let tar: Buffer;
  try {
    tar = gunzipSync(gz);
  } catch {
    return "архив повреждён (не gzip)";
  }
  const str = (b: Buffer) => {
    const z = b.indexOf(0);
    return b.subarray(0, z < 0 ? b.length : z).toString("utf8");
  };
  let longName: string | null = null;
  let off = 0;
  while (off + 512 <= tar.length) {
    const h = tar.subarray(off, off + 512);
    if (h.every((x) => x === 0)) break; // end of archive
    const size = parseInt(str(h.subarray(124, 136)).trim() || "0", 8);
    if (!Number.isFinite(size) || size < 0) return "архив повреждён (размер)";
    const type = String.fromCharCode(h[156]!) || "0";
    const data = tar.subarray(off + 512, off + 512 + size);
    const prefix = h.subarray(257, 263).toString("latin1").startsWith("ustar") ? str(h.subarray(345, 500)) : "";
    const name = longName ?? (prefix ? `${prefix}/${str(h.subarray(0, 100))}` : str(h.subarray(0, 100)));
    off += 512 + Math.ceil(size / 512) * 512;
    if (type === "x") {
      // pax extended header: "<len> path=<name>\n" for the next entry; a linkpath means a link
      const rec = data.toString("utf8");
      if (/\d+ linkpath=/.test(rec)) return "в архиве есть ссылка";
      const m = rec.match(/\d+ path=([^\n]*)\n/);
      longName = m ? m[1]! : null;
      continue;
    }
    if (type === "g") continue; // global pax header: no names
    if (type === "L") {
      longName = str(data);
      continue;
    }
    longName = null;
    if (type !== "0" && type !== "\0" && type !== "5" && type !== "7") return `в архиве запись недопустимого типа (${type === "1" ? "жёсткая ссылка" : type === "2" ? "символическая ссылка" : type}): ${name}`;
    const parts = name.replace(/\/+$/, "").split("/");
    if (name.startsWith("/") || /^[a-zA-Z]:/.test(name) || parts.includes("..") || parts[0] !== "plugin") return `в архиве недопустимый путь: ${name}`;
  }
  return null;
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
  /** Why an update must wait now (a post, an agent call starting, running or answering), or null. */
  busy(): UpdateBusy | null;
  changed(): void;
  log(kind: string, text: string): void;
  now?: () => number;
  exists?: (p: string) => boolean;
  /** How often a started job is polled (tests shorten it). */
  pollMs?: number;
};

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
/** A failure worth another try later (the network, the room restarting, bb not answering): the version is not marked failed. */
class Transient extends Error {}
const transient = async <T>(what: string, fn: () => Promise<T>): Promise<T> => {
  try {
    return await fn();
  } catch (e) {
    throw new Transient(`${what}: ${errText(e)}`);
  }
};

export class Updater {
  private auto = true;
  private pending: Pending | null = null;
  private result: Result | null = null;
  private failedTarget: string | null = null;
  private git: { candidate: GitCandidate; at: number } | null = null;
  private src: InstallSource | null = null;
  private queued = false;
  /** No automatic try before this time (after a failed download). */
  private retryAt = 0;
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
    const wanted = this.queued || (this.auto && this.failedTarget !== p.target && this.now() >= this.retryAt);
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
    if (busy) return this.defer(busy, p.target);
    const started = await this.run(p);
    return started === true ? `обновляю до ${p.target}: плагин перезапустится` : this.defer(started, p.target);
  }

  /** Busy: the update starts on a later tick, when the plugin is free. */
  private defer(busy: UpdateBusy, target: string): string {
    this.queued = true;
    this.d.changed();
    return `${BUSY_TEXT[busy]}: обновлю до ${target}, как только закончится`;
  }

  /**
   * Download, unpack, check, then install. Busy is checked again right before the
   * install (a call may have been taken during the download): then nothing is
   * installed, the release is dropped and the reason returned.
   */
  private async run(p: Extract<Plan, { state: "available" }>): Promise<true | UpdateBusy> {
    this.applying = true;
    this.d.changed();
    let dir: string | null = null;
    try {
      const pending: Pending = { via: p.via, jobId: null, from: this.d.installed, to: p.target, dir: null, at: this.now() };
      if (p.via === "archive") {
        const bytes = await transient("не скачался архив с сервера комнаты", () => this.d.download());
        const bad = unsafeArchive(bytes);
        if (bad) throw new Error(bad);
        dir = join(this.releasesRoot, `${p.target}-${this.now()}`);
        mkdirSync(dir, { recursive: true });
        await this.d.extract(bytes, dir);
        this.verify(join(dir, "plugin"), p.target);
      }
      const busy = this.d.busy();
      if (busy) {
        if (dir) rmSync(dir, { recursive: true, force: true });
        this.d.log("update", `${p.target}: ${busy} — install postponed`);
        return busy;
      }
      // written before the install: it replaces this generation, the next one reads it
      pending.dir = dir;
      await this.save((this.pending = pending));
      pending.jobId = dir
        ? (await transient("bb не принял установку", () => this.d.install(`path:${join(dir!, "plugin")}`))).jobId
        : (await transient("bb не принял обновление", () => this.d.gitUpdate(p.expected!))).jobId;
      await this.save(pending);
      this.d.log("update", `started ${p.via} update ${pending.from} → ${pending.to} (job ${pending.jobId})`);
      this.watch();
      return true;
    } catch (e) {
      if (dir && !this.pending?.jobId) rmSync(dir, { recursive: true, force: true });
      if (e instanceof Transient) {
        this.retryAt = this.now() + RETRY_MS;
        await this.finish(false, `Не удалось обновить до ${p.target}: ${e.message}. Повторю через ${RETRY_MS / 60_000} минут`);
      } else await this.finish(false, `Не удалось обновить до ${p.target}: ${errText(e)}`, p.target);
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
    if (p.dir && !(this.src?.path && inside(this.src.path, realOrSame(p.dir)))) rmSync(p.dir, { recursive: true, force: true });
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
    // the source path is resolved (classifySource), so is the root it is compared with
    const root = realOrSame(this.releasesRoot);
    if (this.src?.kind !== "archive" || !this.src.path || !inside(this.src.path, root)) return;
    const running = relative(root, this.src.path).split(sep)[0] ?? null;
    let names: string[];
    try {
      names = readdirSync(root);
    } catch {
      return;
    }
    for (const n of releasesToPrune(names, running)) rmSync(join(root, n), { recursive: true, force: true });
  }
}
