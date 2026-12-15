// The life of an @agent call in the owner's bb, kept in the plugin's SQLite so
// it survives restarts and room outages.
//
//   waiting ─▶ starting ─▶ running ─▶ replying ─▶ done | failed
//
// - waiting:  claimed from the room, queued behind its conversation
// - starting: a bb thread is being spawned, or the prompt is being sent
// - running:  the call's own turn is queued or working in the bb thread
// - replying: the outcome is stored and is being posted to the channel
//
// A call is settled only by ITS OWN turn (lib/turns.ts): the request that
// carries the call's id, and bb's retries of it. An idle thread, another
// call's turn or the owner typing into the agent's thread never settles a
// call. A failed attempt waits for provider-retry's decision; a turn that
// stalls without completing is closed after STALL_MS; the owner or the room
// admin can cancel a call at any time.
//
// One conversation (channel, thread root, agent, mode) has at most one call in
// starting/running at a time, and calls of one conversation start in order.
import type { Directory, LocalAgentConfig, RunMode } from "./agent";
import { buildPrompt, channelReply, conversationKey, execution, extraProjects, GUEST_PROVIDER, namedRepo, noFileMentions, repoOfKey, repoSlug, runMode, scrubSecrets } from "./agent";
import type { GuestCopies } from "./guest";
import { RoomHttpError, type Agent, type Invocation, type Member, type Message, type RoomPort } from "./client";
import { guessMime, guestReply } from "./protocol";
import type { TurnState } from "./turns";
import type { LinkData } from "./unfurl";

export type { TurnState };

/** The subset of better-sqlite3 (bb.storage.database) and bun:sqlite used here. */
export type Db = {
  prepare(sql: string): { run(...a: unknown[]): unknown; get(...a: unknown[]): unknown; all(...a: unknown[]): unknown[] };
  exec(sql: string): unknown;
};

export const RUNS_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS conversations (key TEXT PRIMARY KEY, thread_id TEXT NOT NULL, mode TEXT NOT NULL, channel_id TEXT NOT NULL, root_id INTEGER NOT NULL, agent_id TEXT NOT NULL, seen_up_to INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS conversations_thread ON conversations (thread_id)`,
  `CREATE TABLE IF NOT EXISTS runs (invocation_id TEXT PRIMARY KEY, conv_key TEXT NOT NULL, thread_id TEXT, status TEXT NOT NULL, payload TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, outcome TEXT, reply TEXT, posted_id INTEGER, attempts INTEGER NOT NULL DEFAULT 0, after_seq INTEGER NOT NULL DEFAULT 0, replying_at INTEGER, needs_owner INTEGER NOT NULL DEFAULT 0, note TEXT)`,
  `CREATE INDEX IF NOT EXISTS runs_conv ON runs (conv_key, status)`,
  // «Сделать PR» made from a guest call's patch
  `CREATE TABLE IF NOT EXISTS prs (invocation_id TEXT PRIMARY KEY, url TEXT NOT NULL, created_at INTEGER NOT NULL)`,
];

export const RUN_STATUSES = ["waiting", "starting", "running", "replying", "done", "failed"] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];
/** A call this bb took and has not finished: queued behind its conversation, starting, running, posting its answer. */
export const OPEN_RUN_STATUSES = ["waiting", "starting", "running", "replying"] as const satisfies readonly RunStatus[];
/**
 * Replacing the plugin now would cut the call (a self-update waits): being started, an agent
 * turn in progress, its answer being posted. A turn waiting for the owner's approval does not
 * count (it may wait for days), nor a call queued behind another one (recovery restarts it).
 */
export const BUSY_RUN_STATUSES = ["starting", "running", "replying"] as const satisfies readonly RunStatus[];
export type BusyReason = "sending" | "claiming" | (typeof BUSY_RUN_STATUSES)[number];
const sqlList = (xs: readonly string[]) => xs.map((x) => `'${x}'`).join(", ");
export type RunRow = {
  invocation_id: string;
  conv_key: string;
  thread_id: string | null;
  status: RunStatus;
  payload: string;
  created_at: number;
  updated_at: number;
  outcome: "done" | "failed" | null;
  reply: string | null;
  posted_id: number | null;
  attempts: number;
  /** Thread event sequence before this call's prompt was sent; its turn is searched after it. */
  after_seq: number;
  replying_at: number | null;
  /** The thread waits for the owner's approval; the room shows it. */
  needs_owner: number;
  /** What the room was last told about a running call (a provider retry, say). */
  note: string | null;
};
export type ConvRow = { key: string; thread_id: string; mode: RunMode; channel_id: string; root_id: number; agent_id: string; seen_up_to: number; created_at: number; updated_at: number };

/** What the lifecycle needs from bb; server.ts implements it with bb.sdk, tests with a fake. */
export type ThreadsPort = {
  spawn(args: { projectId: string; exec: ReturnType<typeof execution>; input: unknown[]; title: string; metadata: Record<string, unknown> }): Promise<string>;
  /** Queue a turn; never steer a turn that is already running. */
  send(threadId: string, input: unknown[], permissionMode?: "accept-edits"): Promise<void>;
  /** The provider the thread runs on, or null if the thread cannot be read. */
  provider(threadId: string): Promise<string | null>;
  /** The thread exists and is not archived. */
  alive(threadId: string): Promise<boolean>;
  status(threadId: string): Promise<string | null>;
  /** Latest event sequence of the thread (0 for a new one). */
  lastSeq(threadId: string): Promise<number>;
  /** This call's turn, found by the call id in the request, after `afterSeq`. */
  turn(threadId: string, invocationId: string, afterSeq: number): Promise<TurnState>;
  /** Approvals or questions waiting for the owner in this thread. */
  pendingInteractions(threadId: string): Promise<number>;
  /** Rows queued in the thread (a scheduled retry, a waiting message). */
  queued(threadId: string): Promise<number>;
  /** provider-retry's decision for a failed request of this thread, or null if it has none (yet). */
  retryDecision(threadId: string, requestId: string): Promise<RetryDecision | null>;
  /** Stop the thread's current turn (a cancelled call). */
  stop(threadId: string): Promise<void>;
  /** A team thread of this project spawned for this invocation (after a crash mid-spawn). */
  findSpawned(projectId: string, invocationId: string): Promise<string | null>;
  upload(projectId: string, bytes: Uint8Array, name: string, mime: string): Promise<Record<string, unknown>>;
  /** `path` is the project's checkout when it is on this machine, else null. */
  projectHost(projectId: string): Promise<{ exists: boolean; hostId: string | null; path: string | null; name?: string | null }>;
};

export type RetryDecision = { kind: "retry"; sendAt: number } | { kind: "decline"; reason: string };

export type Preset = { provider?: string; model?: string; reasoning?: string; permission?: string };

export type RunsDeps = {
  db: Db;
  room: () => RoomPort | null;
  threads: ThreadsPort;
  /** Working copies of calls not from the owner (lib/guest.ts). */
  guests: GuestCopies;
  me: () => Member | null;
  /** This bb install; the room remembers which seat took a call. */
  seat: string;
  directory: () => Directory;
  channelName: (channelId: string) => string;
  agent: (agentId: string) => Agent | null;
  localAgent: (handle: string) => LocalAgentConfig | null;
  preset: (name: string) => Promise<Preset | null>;
  /** A message from the room to keep in the local mirror. */
  saw?: (m: Message) => void;
  /** GitHub and Linear refs in these messages as prompt data (lib/unfurl.ts); never fails the call. */
  links?: (messages: Message[], mode: RunMode) => Promise<LinkData[]>;
  sawInvocation?: (i: Invocation) => void;
  log: (kind: string, text: string) => void;
  changed?: () => void;
  now?: () => number;
};

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
/** A reply that could not be delivered for this long is dropped (the call is closed as failed). */
const GIVE_UP_MS = 24 * 3600_000;
/** Server says this seat took a call but nothing here works on it for this long: close it. */
const ORPHAN_MS = 120_000;
/** The thread is idle and the call's request never showed up in it (the queued message was removed). */
const LOST_PROMPT_MS = 10 * 60_000;
/** A failed attempt waits this long for provider-retry's decision (its own guidance: at most a minute). */
const DECISION_WAIT_MS = 60_000;
/** Nothing happened in the call's turn for this long, the thread is not working and nothing is queued: it stalled. */
export const STALL_MS = 10 * 60_000;
/** A call another seat (or no seat, before 0.3) took is closed as lost after this long. */
const FOREIGN_ORPHAN_MS = 24 * 3600_000;
/** Files of the thread given to one call; the newest win, the rest are only named. */
export const MAX_CALL_FILES = 20;
const MAX_CALL_BYTES = 60 * 1024 * 1024;
/** How often the room's open calls are compared with this bb's (startup always looks). */
const ORPHAN_SCAN_MS = 10 * 60_000;

export class Runs {
  private chains = new Map<string, Promise<void>>();
  private claiming = new Set<string>();
  private checking = new Set<string>();
  private recheck = new Set<string>();
  private recovered = false;
  private lastOrphanScan = 0;
  private readonly now: () => number;

  constructor(private readonly d: RunsDeps) {
    for (const s of RUNS_SCHEMA) d.db.exec(s);
    this.now = d.now ?? Date.now;
  }

  // ------------------------------------------------------------ queries

  run(invocationId: string): RunRow | null {
    return (this.d.db.prepare(`SELECT * FROM runs WHERE invocation_id = ?`).get(invocationId) as RunRow | undefined) ?? null;
  }
  /** A call of this conversation is not finished (the copy is in use). */
  openIn(convKey: string): boolean {
    return !!this.d.db.prepare(`SELECT 1 FROM runs WHERE conv_key = ? AND status IN (${sqlList(OPEN_RUN_STATUSES)}) LIMIT 1`).get(convKey);
  }
  /** The newest call of this conversation: the one whose patch is in the copy now. */
  latestIn(convKey: string): RunRow | null {
    return (this.d.db.prepare(`SELECT * FROM runs WHERE conv_key = ? ORDER BY created_at DESC, rowid DESC LIMIT 1`).get(convKey) as RunRow | undefined) ?? null;
  }
  prUrl(invocationId: string): string | null {
    return (this.d.db.prepare(`SELECT url FROM prs WHERE invocation_id = ?`).get(invocationId) as { url: string } | undefined)?.url ?? null;
  }
  savePr(invocationId: string, url: string) {
    this.d.db.prepare(`INSERT OR REPLACE INTO prs (invocation_id, url, created_at) VALUES (?, ?, ?)`).run(invocationId, url, this.now());
  }
  conversation(key: string): ConvRow | null {
    return (this.d.db.prepare(`SELECT * FROM conversations WHERE key = ?`).get(key) as ConvRow | undefined) ?? null;
  }
  conversationOfThread(threadId: string): ConvRow | null {
    return (this.d.db.prepare(`SELECT * FROM conversations WHERE thread_id = ? ORDER BY updated_at DESC LIMIT 1`).get(threadId) as ConvRow | undefined) ?? null;
  }
  /** The call a thread is answering right now (for team_post). */
  activeOn(threadId: string): RunRow | null {
    return (this.d.db.prepare(`SELECT * FROM runs WHERE thread_id = ? AND status = 'running' ORDER BY created_at LIMIT 1`).get(threadId) as RunRow | undefined) ?? null;
  }
  /** Why the plugin must not be replaced now (see BUSY_RUN_STATUSES), or null. */
  busy(): BusyReason | null {
    if (this.claiming.size || this.chains.size) return "claiming";
    const r = this.d.db.prepare(`SELECT status FROM runs WHERE status IN (${sqlList(BUSY_RUN_STATUSES)}) AND NOT (status = 'running' AND needs_owner = 1) LIMIT 1`).get() as { status: BusyReason } | undefined;
    return r?.status ?? null;
  }
  recent(limit = 10): RunRow[] {
    return this.d.db.prepare(`SELECT * FROM runs ORDER BY created_at DESC LIMIT ?`).all(limit) as RunRow[];
  }
  private set(id: string, patch: Partial<RunRow>, onlyIf?: RunStatus) {
    const keys = Object.keys(patch);
    const sql = `UPDATE runs SET ${keys.map((k) => `${k} = ?`).join(", ")}, updated_at = ? WHERE invocation_id = ?${onlyIf ? " AND status = ?" : ""}`;
    const args = [...keys.map((k) => (patch as Record<string, unknown>)[k]), this.now(), id, ...(onlyIf ? [onlyIf] : [])];
    return (this.d.db.prepare(sql).run(...args) as { changes?: number }).changes ?? 0;
  }

  // ------------------------------------------------------------ intake

  /** A call queued for this owner: claim it and queue it behind its conversation. */
  async take(inv: Invocation): Promise<void> {
    const me = this.d.me();
    const room = this.d.room();
    if (!me || !room || inv.owner_id !== me.id) return;
    // a delivered call claimed by this seat whose claim response was lost is taken again
    if (inv.status !== "queued" && !(inv.status === "delivered" && inv.claimed_by === this.d.seat)) return;
    if (this.run(inv.id) || this.claiming.has(inv.id)) return;
    this.claiming.add(inv.id);
    let claimed: Invocation;
    let key: string;
    try {
      // before the claim: if the thread cannot be read, the call is retried later
      key = await this.keyFor(inv);
      const r = await room.claim(inv.id, this.d.seat);
      if (!r.claimed) return; // another seat of this owner took it, or it is no longer queued
      claimed = r.invocation;
    } catch (e) {
      // Not claimed (or the answer was lost): the call is retried from the next
      // `invocations` message or poll; the same seat may claim it again.
      this.d.log("claim", `${inv.id} not claimed (${errText(e)}); will retry`);
      return;
    } finally {
      this.claiming.delete(inv.id);
    }
    this.d.sawInvocation?.(claimed);
    const t = this.now();
    this.d.db
      .prepare(`INSERT OR IGNORE INTO runs (invocation_id, conv_key, thread_id, status, payload, created_at, updated_at) VALUES (?, ?, NULL, 'waiting', ?, ?, ?)`)
      .run(claimed.id, key, JSON.stringify(claimed), t, t);
    await this.kick(key);
  }

  /** The agent's repositories by the name a message may use. */
  private async repos(cfg: LocalAgentConfig): Promise<{ id: string; name: string }[]> {
    const out: { id: string; name: string }[] = [];
    for (const id of [cfg.project_id, ...extraProjects(cfg)]) {
      const p = await this.d.threads.projectHost(id);
      if (p.exists) out.push({ id, name: repoSlug(p.name ?? id) });
    }
    return out;
  }

  /**
   * The conversation a call belongs to. With several repositories: the one the
   * message names, else the one this branch used last, else the primary.
   */
  private async keyFor(inv: Invocation): Promise<string> {
    const mode = runMode(inv);
    const base = conversationKey(inv, mode);
    const cfg = this.d.localAgent(this.d.agent(inv.agent_id)?.handle ?? "");
    const room = this.d.room();
    if (!cfg || !room || !extraProjects(cfg).length) return base;
    const named = namedRepo((await room.thread(inv.root_id)).messages.find((m) => m.id === inv.message_id)?.text ?? "");
    if (named) {
      const hit = (await this.repos(cfg)).find((r) => r.name === named);
      // an unknown name is reported by dispatch
      return hit && hit.id !== cfg.project_id ? conversationKey(inv, mode, hit.id) : base;
    }
    const last = this.d.db.prepare(`SELECT conv_key FROM runs WHERE conv_key = ? OR substr(conv_key, 1, length(?)) = ? ORDER BY created_at DESC, rowid DESC LIMIT 1`).get(base, `${base}:`, `${base}:`) as { conv_key: string } | undefined;
    const used = last ? repoOfKey(last.conv_key) : null;
    return used && extraProjects(cfg).includes(used) ? last!.conv_key : base;
  }

  /** Start the next waiting call of a conversation unless one is already in progress. Serialized per key. */
  kick(key: string): Promise<void> {
    const prev = this.chains.get(key) ?? Promise.resolve();
    const next = prev.then(() => this.startNext(key)).catch((e) => this.d.log("error", `conversation ${key}: ${errText(e)}`));
    this.chains.set(key, next);
    void next.finally(() => {
      if (this.chains.get(key) === next) this.chains.delete(key);
    });
    return next;
  }

  private async startNext(key: string) {
    if (this.d.db.prepare(`SELECT 1 FROM runs WHERE conv_key = ? AND status IN ('starting', 'running')`).get(key)) return;
    const next = this.d.db.prepare(`SELECT * FROM runs WHERE conv_key = ? AND status = 'waiting' ORDER BY created_at LIMIT 1`).get(key) as RunRow | undefined;
    if (!next) return;
    const inv = JSON.parse(next.payload) as Invocation;
    let threadId: string | null = null;
    try {
      threadId = await this.dispatch(inv, key);
    } catch (e) {
      this.d.log("error", `dispatch ${inv.id}: ${errText(e)}`);
      await this.settle(inv, "failed", errText(e));
      await this.startNext(key);
      return;
    }
    // the turn may already have finished (or its idle event come) before the call was marked running
    await this.check(threadId);
  }

  private async dispatch(inv: Invocation, key: string): Promise<string> {
    const room = this.d.room();
    if (!room) throw new Error("нет подключения к комнате");
    const agent = this.d.agent(inv.agent_id);
    if (!agent) throw new Error("агент не найден");
    const cfg = this.d.localAgent(agent.handle);
    if (!cfg) throw new Error(`@${agent.handle} не настроен в bb хозяина: нужен проект (страница «Команда» → «Мои агенты»)`);
    const mode = runMode(inv);
    const projectId = repoOfKey(key) ?? cfg.project_id;
    const several = extraProjects(cfg).length > 0;
    if (projectId !== cfg.project_id && !extraProjects(cfg).includes(projectId)) throw new Error("этот репозиторий больше не подключён к агенту");
    let repo: string | null = null;
    if (several) {
      const repos = await this.repos(cfg);
      const text = (await room.thread(inv.root_id)).messages.find((m) => m.id === inv.message_id)?.text ?? "";
      const named = namedRepo(text);
      if (named && !repos.some((r) => r.name === named)) throw new Error(`у @${agent.handle} нет репозитория «${named}». Есть: ${repos.map((r) => `repo:${r.name}`).join(", ")}`);
      repo = repos.find((r) => r.id === projectId)?.name ?? null;
    }
    const conv = this.conversation(key);
    let threadId = conv?.thread_id ?? null;
    if (threadId && !(await this.d.threads.alive(threadId))) threadId = null; // archived or deleted: start over
    // a guest thread without a guarded copy (started before the guard) is never continued
    if (threadId && mode === "guest" && !this.d.guests.ready(key)) threadId = null;
    // nor one the owner switched to another provider: the guard is a claude-code hook
    if (threadId && mode === "guest" && (await this.d.threads.provider(threadId)) !== GUEST_PROVIDER) threadId = null;

    let project: Awaited<ReturnType<ThreadsPort["projectHost"]>> | null = null;
    let guestPath: string | null = null;
    if (!threadId || mode === "guest") {
      project = await this.d.threads.projectHost(projectId);
      if (!project.exists) throw new Error(`проект ${projectId} не найден в bb хозяина`);
    }
    if (mode === "guest") {
      if (!project!.path) throw new Error("вызовы не от хозяина работают только с проектом на этой машине");
      try {
        guestPath = await this.d.guests.prepare(key, project!.path);
      } catch (e) {
        throw new Error(`не удалось создать отдельную рабочую копию для вызова не от хозяина (${errText(e)}). Проект агента должен быть git-репозиторием.`);
      }
    }

    const { messages } = await room.thread(inv.root_id);
    messages.forEach((m) => this.d.saw?.(m));
    const trigger = messages.find((m) => m.id === inv.message_id);
    if (!trigger) throw new Error(`сообщение ${inv.message_id} не найдено`);
    const dir = this.d.directory();
    const requester = inv.requested_by_kind === "agent" ? `@${dir.agents.find((a) => a.id === inv.requested_by_id)?.handle ?? "агент"}` : `@${dir.members.find((m) => m.id === inv.requested_by_id)?.name ?? "?"}`;

    const attachments: { name: string; path: string }[] = [];
    const files: Record<string, unknown>[] = [];
    const seenBefore = threadId ? (conv?.seen_up_to ?? 0) : 0;
    // A guest (in its own copy) and «give the thread to my agent» get the files of the whole
    // thread (of the new messages in a continued conversation), newest first within the limit.
    // An ordinary call of the owner gets the files of its own message only: files of other
    // people reach the owner's checkout only when the owner asks for the whole thread.
    const skippedFiles: string[] = [];
    const wanted = new Map(trigger.files.map((f) => [f.id, f]));
    let size = trigger.files.reduce((n, f) => n + f.size, 0);
    const whole = mode === "guest" || !!inv.assigned;
    for (const f of whole ? messages.filter((m) => m.id > seenBefore).flatMap((m) => m.files).reverse() : []) {
      if (wanted.has(f.id)) continue;
      if (wanted.size >= MAX_CALL_FILES || size + f.size > MAX_CALL_BYTES) skippedFiles.push(f.name);
      else {
        wanted.set(f.id, f);
        size += f.size;
      }
    }
    for (const f of wanted.values()) {
      const bytes = await room.download(f.id);
      // A guest reads every file from its own copy, images too: bb's attachment paths are outside its reach.
      if (mode === "guest") {
        attachments.push({ name: f.name, path: this.d.guests.attach(key, f.id, f.name, bytes) });
        continue;
      }
      const up = await this.d.threads.upload(projectId, bytes, f.name.replace(/@/g, "_"), guessMime(f.name, f.mime));
      attachments.push({ name: f.name, path: String(up.path) });
      files.push(up);
    }
    let links: LinkData[] = [];
    try {
      // a continued conversation gets the refs of the new messages only
      links = (await this.d.links?.(messages.filter((m) => m.id > seenBefore), mode)) ?? [];
    } catch (e) {
      this.d.log("warn", `links for ${inv.id}: ${errText(e)}`);
    }
    const prompt = buildPrompt({
      links,
      agent,
      ownerName: this.d.me()?.name ?? "хозяин",
      channelName: this.d.channelName(inv.channel_id),
      mode,
      requester,
      trigger,
      thread: messages,
      dir,
      attachments,
      skippedFiles,
      repo,
      seenUpTo: seenBefore,
      followUp: !!threadId,
      invocationId: inv.id,
    });
    const input = [{ type: "text", text: prompt, mentions: [] }, ...files];
    const seen = Math.max(...messages.map((m) => m.id));

    if (threadId) {
      // The marker and the thread are stored before sending: recovery searches the
      // thread for this call's request after this point instead of guessing.
      const afterSeq = await this.d.threads.lastSeq(threadId);
      this.set(inv.id, { status: "starting", thread_id: threadId, after_seq: afterSeq });
      await this.d.threads.send(threadId, input, mode === "guest" ? "accept-edits" : undefined);
      this.d.db.prepare(`UPDATE conversations SET seen_up_to = ?, updated_at = ? WHERE key = ?`).run(seen, this.now(), key);
    } else {
      this.set(inv.id, { status: "starting", thread_id: null, after_seq: 0 });
      const p = cfg.preset ? await this.d.preset(cfg.preset) : null;
      if (cfg.preset && !p) this.d.log("warn", `preset ${cfg.preset} not found; using the agent's own settings`);
      const exec = execution(cfg, { provider: p?.provider, model: p?.model, reasoning: p?.reasoning, permission: p?.permission }, mode, project!.hostId, guestPath);
      const title = noFileMentions(`@${agent.handle} · #${this.d.channelName(inv.channel_id)}: ${cut(trigger.text.replace(/\s+/g, " ").replace(/@[\w.-]+\s*/g, "").trim() || "вызов", 60)}`);
      threadId = await this.d.threads.spawn({
        projectId,
        exec,
        input,
        title,
        metadata: { team: { key, mode, agent: agent.handle, channel: this.d.channelName(inv.channel_id), root_id: inv.root_id, invocation: inv.id } },
      });
      this.recordConversation(key, threadId, mode, inv, seen);
    }
    if (!this.set(inv.id, { status: "running", thread_id: threadId }, "starting")) {
      // cancelled in the room while it was starting
      this.d.log("cancel", `${inv.id} was closed while starting; its turn is stopped`);
      await this.d.threads.stop(threadId).catch(() => {});
      return threadId;
    }
    await this.report(inv.id, "running");
    this.d.log("run", `${inv.id} @${agent.handle} ${mode} → ${threadId}`);
    this.d.changed?.();
    return threadId;
  }

  /** Progress statuses are cosmetic; the room ignores them once a call is done. */
  private async report(id: string, status: "running" | "needs_owner", note: string | null = null) {
    try {
      const { invocation } = await this.d.room()!.setStatus(id, status, note);
      this.d.sawInvocation?.(invocation);
    } catch (e) {
      this.d.log("warn", `status ${status} for ${id}: ${errText(e)}`);
    }
  }

  private recordConversation(key: string, threadId: string, mode: RunMode, inv: Invocation, seen: number) {
    const t = this.now();
    this.d.db
      .prepare(
        `INSERT INTO conversations (key, thread_id, mode, channel_id, root_id, agent_id, seen_up_to, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET thread_id = excluded.thread_id, seen_up_to = excluded.seen_up_to, updated_at = excluded.updated_at`,
      )
      .run(key, threadId, mode, inv.channel_id, inv.root_id, inv.agent_id, seen, t, t);
  }

  // ------------------------------------------------------------ outcomes

  /**
   * Something happened in a bb thread (idle, failed, an approval request, a
   * periodic look): settle the calls whose own turn finished there, and keep the
   * room informed while one waits for the owner or for a provider retry.
   */
  async check(threadId: string): Promise<void> {
    if (this.checking.has(threadId)) {
      this.recheck.add(threadId); // look again right after the current look
      return;
    }
    this.checking.add(threadId);
    try {
      do {
        this.recheck.delete(threadId);
        await this.checkOnce(threadId);
      } while (this.recheck.has(threadId));
    } finally {
      this.checking.delete(threadId);
    }
  }

  private async checkOnce(threadId: string) {
    const running = this.d.db.prepare(`SELECT * FROM runs WHERE thread_id = ? AND status = 'running' ORDER BY created_at`).all(threadId) as RunRow[];
    for (const r of running) {
      const inv = JSON.parse(r.payload) as Invocation;
      const close = async (outcome: "done" | "failed", text: string) => {
        await this.settle(inv, outcome, text);
        await this.kick(r.conv_key);
      };
      const turn = await this.d.threads.turn(threadId, inv.id, r.after_seq);
      if (turn.state === "done") {
        // the guard's marker is missing: the copy's hooks never ran, so nothing restricted this turn
        if (runMode(inv) === "guest" && !this.d.guests.armed(r.conv_key)) await close("failed", "защита рабочей копии не включилась, поэтому ответ не опубликован. Хозяину: проверьте тред агента.");
        else await close("done", turn.text ?? "");
        continue;
      }
      if (turn.state === "mixed") {
        await close("failed", "в ход агента попал ввод хозяина, поэтому ответ не публикуется автоматически. Хозяин может переслать его сам или повторите @.");
        continue;
      }
      const status = await this.d.threads.status(threadId);
      if (status === null) {
        await close("failed", "тред bb удалён");
        continue;
      }
      if (turn.state === "failed") {
        // provider-retry owns failed turns: wait for its decision on this request
        const decision = await this.d.threads.retryDecision(threadId, turn.requestId);
        if (decision?.kind === "retry") {
          const note = `сбой провайдера, повтор в ${new Date(decision.sendAt).toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" })}`;
          if (r.note !== note) {
            this.set(inv.id, { note }, "running");
            await this.report(inv.id, "running", note);
          }
        } else if (decision?.kind === "decline" || this.now() - turn.at > DECISION_WAIT_MS) {
          await close("failed", decision?.kind === "decline" ? `${turn.error}; повтора не будет (${decision.reason})` : turn.error);
        }
        continue;
      }
      if (r.note && turn.state === "running") {
        this.set(inv.id, { note: null }, "running");
        await this.report(inv.id, "running");
      }
      if (turn.state === "absent" && status === "idle" && this.now() - r.updated_at > LOST_PROMPT_MS) {
        await close("failed", "запрос не дошёл до треда bb (сообщение в очереди удалили?)");
        continue;
      }
      if ((turn.state === "running" || turn.state === "requested") && status !== "active" && this.now() - Math.max(turn.lastAt, r.updated_at) > STALL_MS && (await this.d.threads.queued(threadId)) === 0) {
        await close("failed", "ход агента оборвался без завершения (нет событий больше 10 минут). Повторите @, если ответ ещё нужен.");
        continue;
      }
      if (turn.state === "running") {
        const waiting = (await this.d.threads.pendingInteractions(threadId)) > 0;
        if (waiting !== !!r.needs_owner) {
          this.set(inv.id, { needs_owner: waiting ? 1 : 0 }, "running");
          await this.report(inv.id, waiting ? "needs_owner" : "running");
        }
      }
    }
  }

  /**
   * The room closed a call this bb still works on (the owner or the admin
   * cancelled it): stop its turn, drop it here without posting, start the next.
   */
  async closedInRoom(inv: Invocation): Promise<void> {
    if (inv.status !== "done" && inv.status !== "failed") return;
    const r = this.run(inv.id);
    if (!r || !["waiting", "starting", "running"].includes(r.status)) return;
    this.set(inv.id, { status: inv.status, note: inv.error ?? null });
    if (r.status === "running" && r.thread_id && (await this.d.threads.status(r.thread_id)) === "active") {
      try {
        await this.d.threads.stop(r.thread_id);
      } catch (e) {
        this.d.log("warn", `stop ${r.thread_id}: ${errText(e)}`);
      }
    }
    this.d.log("cancel", `${inv.id} closed in the room (${inv.error ?? inv.status})`);
    await this.kick(r.conv_key);
    this.d.changed?.();
  }

  /**
   * Store the outcome first (status `replying`), then post it. A stored outcome
   * survives a room outage or a restart and is retried by deliverPending().
   */
  async settle(inv: Invocation, outcome: "done" | "failed", text: string): Promise<void> {
    const reply = outcome === "failed" ? cut(scrubSecrets(text), 500) : channelReply(text);
    const t = this.now();
    this.d.db
      .prepare(
        `INSERT INTO runs (invocation_id, conv_key, thread_id, status, payload, created_at, updated_at, outcome, reply, replying_at) VALUES (?, ?, NULL, 'replying', ?, ?, ?, ?, ?, ?)
         ON CONFLICT(invocation_id) DO UPDATE SET status = 'replying', outcome = excluded.outcome, reply = excluded.reply, updated_at = excluded.updated_at, replying_at = excluded.replying_at
         WHERE runs.status NOT IN ('replying', 'done', 'failed')`,
      )
      .run(inv.id, this.run(inv.id)?.conv_key ?? conversationKey(inv, runMode(inv)), JSON.stringify(inv), t, t, outcome, reply, t);
    await this.deliver(inv.id);
  }

  /** Post a stored outcome. The server keeps one final answer per call, so a retry never doubles it. */
  async deliver(invocationId: string): Promise<boolean> {
    const r = this.run(invocationId);
    const room = this.d.room();
    if (!r || r.status !== "replying" || !room || !r.outcome) return false;
    const inv = JSON.parse(r.payload) as Invocation;
    const agent = this.d.agent(inv.agent_id);
    this.set(inv.id, { attempts: r.attempts + 1 });
    let posted = r.posted_id;
    try {
      if (!posted) {
        if (!agent) throw new RoomHttpError(404, "agent is gone");
        const text = r.outcome === "failed" ? `⚠️ Не получилось: ${r.reply}` : guestReply(r.reply ?? "", runMode(inv) === "guest");
        const res = await room.post({ channel: inv.channel_id, root_id: inv.root_id, as_agent: agent.handle, invocation_id: inv.id, final: true, text });
        posted = res.message.id;
        this.set(inv.id, { posted_id: posted });
        this.d.saw?.(res.message);
        this.d.db.prepare(`UPDATE conversations SET seen_up_to = MAX(seen_up_to, ?) WHERE key = ?`).run(posted, r.conv_key);
      }
      const { invocation } = await room.setStatus(inv.id, r.outcome, r.outcome === "failed" ? r.reply : null);
      this.d.sawInvocation?.(invocation);
      this.set(inv.id, { status: r.outcome });
      this.d.log(r.outcome, `${inv.id} delivered to the channel`);
      this.d.changed?.();
      return true;
    } catch (e) {
      const permanent = e instanceof RoomHttpError && e.permanent;
      if (permanent || this.now() - (r.replying_at ?? r.updated_at) > GIVE_UP_MS) {
        // The room refused for good (agent removed, call gone) or it has been a day: stop retrying.
        // If the answer is already in the channel, the call keeps its real outcome locally.
        this.set(inv.id, { status: posted ? r.outcome : "failed" });
        this.d.log("error", `deliver ${inv.id} gave up: ${errText(e)}`);
        if (!posted) {
          try {
            await room.setStatus(inv.id, "failed", `ответ не доставлен: ${errText(e)}`);
          } catch {
            // best effort
          }
        }
        this.d.changed?.();
        return false;
      }
      this.d.log("error", `deliver ${inv.id} (will retry): ${errText(e)}`);
      return false;
    }
  }

  async deliverPending(): Promise<void> {
    for (const r of this.d.db.prepare(`SELECT invocation_id FROM runs WHERE status = 'replying' ORDER BY updated_at`).all() as { invocation_id: string }[]) await this.deliver(r.invocation_id);
  }

  // ------------------------------------------------------------ recovery

  /**
   * After a restart (once per process) and after every reconnect.
   *
   * Once per process, before anything new starts: calls left in `starting` by a
   * crash. Without a thread: find the thread spawned for it, else start again.
   * With a thread: if its request is in the thread it is running, else send again.
   *
   * Every time: look at running calls, start waiting ones, deliver stored
   * answers, close calls the room says this seat took but this bb lost.
   */
  async recover(): Promise<void> {
    if (!this.recovered) {
      this.recovered = true;
      for (const r of this.d.db.prepare(`SELECT * FROM runs WHERE status = 'starting'`).all() as RunRow[]) {
        if (this.chains.has(r.conv_key)) continue; // something in this process already works on it
        const inv = JSON.parse(r.payload) as Invocation;
        try {
          let threadId = r.thread_id;
          if (!threadId) {
            const cfg = this.d.localAgent(this.d.agent(inv.agent_id)?.handle ?? "");
            threadId = cfg ? await this.d.threads.findSpawned(repoOfKey(r.conv_key) ?? cfg.project_id, inv.id) : null;
            if (threadId) this.recordConversation(r.conv_key, threadId, runMode(inv), inv, inv.message_id);
          } else if ((await this.d.threads.turn(threadId, inv.id, r.after_seq)).state === "absent") threadId = null;
          if (threadId) {
            if (this.set(inv.id, { status: "running", thread_id: threadId }, "starting")) this.d.log("recover", `${inv.id} was already started in ${threadId}`);
          } else if (this.set(inv.id, { status: "waiting" }, "starting")) this.d.log("recover", `${inv.id} did not start; queued again`);
        } catch (e) {
          this.d.log("error", `recover ${inv.id}: ${errText(e)}`);
        }
      }
    }
    await this.sweep();
    for (const r of this.d.db.prepare(`SELECT DISTINCT conv_key FROM runs WHERE status = 'waiting'`).all() as { conv_key: string }[]) await this.kick(r.conv_key);
    await this.closeOrphans();
  }

  /** Once a minute and on recovery: look at every running call, deliver stored answers. */
  async sweep(): Promise<void> {
    const threads = this.d.db.prepare(`SELECT DISTINCT thread_id FROM runs WHERE status = 'running' AND thread_id IS NOT NULL`).all() as { thread_id: string }[];
    for (const t of threads) {
      try {
        await this.check(t.thread_id);
      } catch (e) {
        this.d.log("error", `check ${t.thread_id}: ${errText(e)}`);
      }
    }
    await this.deliverPending();
  }

  private async closeOrphans() {
    const me = this.d.me();
    const room = this.d.room();
    if (!me || !room) return;
    if (this.lastOrphanScan && this.now() - this.lastOrphanScan < ORPHAN_SCAN_MS) return;
    this.lastOrphanScan = this.now();
    let list: Invocation[];
    try {
      list = (await room.openInvocations()).invocations;
    } catch (e) {
      this.d.log("error", `orphans: ${errText(e)}`);
      return;
    }
    for (const inv of list) {
      if (inv.owner_id !== me.id) continue;
      if (inv.status !== "delivered" && inv.status !== "running" && inv.status !== "needs_owner") continue;
      if (inv.claimed_by !== this.d.seat) {
        // Another seat of this owner may be working on it; after a day (or with no seat at all,
        // a call taken before 0.3) nobody is, and the branch would wait forever.
        if (this.now() - inv.updated_at > FOREIGN_ORPHAN_MS) {
          this.d.log("orphan", `${inv.id} of seat ${inv.claimed_by ?? "none"} is stale`);
          await this.settle(inv, "failed", "вызов завис в bb хозяина и закрыт по сроку. Повторите @, если ответ ещё нужен.");
        }
        continue;
      }
      const local = this.run(inv.id);
      if (!local && inv.status === "delivered") {
        // claimed by this seat, the answer to the claim was lost: take it now
        await this.take(inv);
        continue;
      }
      if (this.now() - inv.updated_at < ORPHAN_MS) continue;
      if (local && (OPEN_RUN_STATUSES as readonly string[]).includes(local.status)) continue;
      if (local && (local.status === "done" || local.status === "failed") && local.posted_id) {
        // answered here, only the status update was lost
        try {
          await room.setStatus(inv.id, local.status, local.status === "failed" ? local.reply : null);
        } catch {
          // next recovery
        }
        continue;
      }
      this.d.log("orphan", `${inv.id} was ${inv.status} on the server but not active here`);
      await this.settle(inv, "failed", "вызов прервался в bb хозяина (перезапуск). Повторите @, если ответ ещё нужен.");
    }
  }
}
