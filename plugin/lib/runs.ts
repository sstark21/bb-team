// The life of an @agent call in the owner's bb, kept in the plugin's SQLite so
// it survives restarts and room outages.
//
//   waiting ─▶ starting ─▶ running ─▶ replying ─▶ done | failed
//
// - waiting:  claimed from the room, queued behind its conversation
// - starting: a bb thread is being spawned, or the prompt is being sent
// - running:  the bb thread works; its idle/failed event settles the call
// - replying: the outcome is stored and is being posted to the channel
//
// One conversation (channel, thread root, agent, mode) has at most one call in
// starting/running at a time, and calls of one conversation start in order.
import type { Directory, LocalAgentConfig, RunMode } from "./agent";
import { buildPrompt, channelReply, conversationKey, execution, runMode, scrubSecrets } from "./agent";
import { RoomHttpError, type Agent, type Invocation, type Member, type Message, type RoomPort } from "./client";

/** The subset of better-sqlite3 (bb.storage.database) and bun:sqlite used here. */
export type Db = {
  prepare(sql: string): { run(...a: unknown[]): unknown; get(...a: unknown[]): unknown; all(...a: unknown[]): unknown[] };
  exec(sql: string): unknown;
};

export const RUNS_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS conversations (key TEXT PRIMARY KEY, thread_id TEXT NOT NULL, mode TEXT NOT NULL, channel_id TEXT NOT NULL, root_id INTEGER NOT NULL, agent_id TEXT NOT NULL, seen_up_to INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS conversations_thread ON conversations (thread_id)`,
  `CREATE TABLE IF NOT EXISTS runs (invocation_id TEXT PRIMARY KEY, conv_key TEXT NOT NULL, thread_id TEXT, status TEXT NOT NULL, payload TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, outcome TEXT, reply TEXT, posted_id INTEGER, attempts INTEGER NOT NULL DEFAULT 0)`,
  `CREATE INDEX IF NOT EXISTS runs_conv ON runs (conv_key, status)`,
];

export type RunStatus = "waiting" | "starting" | "running" | "replying" | "done" | "failed";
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
};
export type ConvRow = { key: string; thread_id: string; mode: RunMode; channel_id: string; root_id: number; agent_id: string; seen_up_to: number; created_at: number; updated_at: number };

/** What the lifecycle needs from bb; server.ts implements it with bb.sdk, tests with a fake. */
export type ThreadsPort = {
  spawn(args: { projectId: string; exec: ReturnType<typeof execution>; input: unknown[]; title: string; metadata: Record<string, unknown> }): Promise<string>;
  send(threadId: string, input: unknown[]): Promise<void>;
  /** The thread exists and is not archived. */
  alive(threadId: string): Promise<boolean>;
  status(threadId: string): Promise<string | null>;
  output(threadId: string): Promise<string | null>;
  /** A team thread of this project spawned for this invocation (after a crash mid-spawn). */
  findSpawned(projectId: string, invocationId: string): Promise<string | null>;
  /** The thread's recent history contains this invocation's prompt. */
  received(threadId: string, invocationId: string): Promise<boolean>;
  upload(projectId: string, bytes: Uint8Array, name: string, mime: string): Promise<Record<string, unknown>>;
  projectHost(projectId: string): Promise<{ exists: boolean; hostId: string | null }>;
};

export type Preset = { provider?: string; model?: string; reasoning?: string; permission?: string };

export type RunsDeps = {
  db: Db;
  room: () => RoomPort | null;
  threads: ThreadsPort;
  me: () => Member | null;
  directory: () => Directory;
  channelName: (channelId: string) => string;
  agent: (agentId: string) => Agent | null;
  localAgent: (handle: string) => LocalAgentConfig | null;
  preset: (name: string) => Promise<Preset | null>;
  /** A message from the room to keep in the local mirror. */
  saw?: (m: Message) => void;
  sawInvocation?: (i: Invocation) => void;
  log: (kind: string, text: string) => void;
  changed?: () => void;
  now?: () => number;
};

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
/** A reply that could not be delivered for this long is dropped (the call is closed as failed). */
const GIVE_UP_MS = 24 * 3600_000;
/** Server says a call is taken but this bb no longer works on it for this long: close it. */
const ORPHAN_MS = 120_000;

export class Runs {
  private chains = new Map<string, Promise<void>>();
  private claiming = new Set<string>();
  private readonly now: () => number;

  constructor(private readonly d: RunsDeps) {
    for (const s of RUNS_SCHEMA) d.db.exec(s);
    this.now = d.now ?? Date.now;
  }

  // ------------------------------------------------------------ queries

  run(invocationId: string): RunRow | null {
    return (this.d.db.prepare(`SELECT * FROM runs WHERE invocation_id = ?`).get(invocationId) as RunRow | undefined) ?? null;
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
  recent(limit = 10): RunRow[] {
    return this.d.db.prepare(`SELECT * FROM runs ORDER BY created_at DESC LIMIT ?`).all(limit) as RunRow[];
  }
  private set(id: string, patch: Partial<RunRow>) {
    const keys = Object.keys(patch);
    this.d.db.prepare(`UPDATE runs SET ${keys.map((k) => `${k} = ?`).join(", ")}, updated_at = ? WHERE invocation_id = ?`).run(...keys.map((k) => (patch as Record<string, unknown>)[k]), this.now(), id);
  }

  // ------------------------------------------------------------ intake

  /** A call queued for this owner: claim it and queue it behind its conversation. */
  async take(inv: Invocation): Promise<void> {
    const me = this.d.me();
    const room = this.d.room();
    if (!me || !room || inv.owner_id !== me.id || inv.status !== "queued") return;
    if (this.run(inv.id) || this.claiming.has(inv.id)) return;
    this.claiming.add(inv.id);
    let claimed: Invocation;
    try {
      const r = await room.claim(inv.id);
      if (!r.claimed) return; // another seat of this owner took it, or it is no longer queued
      claimed = r.invocation;
    } catch (e) {
      // Not claimed: the call stays queued on the server and comes back with the next
      // `invocations` message or poll. Nothing is recorded, nothing is posted.
      this.d.log("claim", `${inv.id} not claimed (${errText(e)}); will retry`);
      return;
    } finally {
      this.claiming.delete(inv.id);
    }
    this.d.sawInvocation?.(claimed);
    const key = conversationKey(claimed, runMode(claimed));
    const t = this.now();
    this.d.db
      .prepare(`INSERT OR IGNORE INTO runs (invocation_id, conv_key, thread_id, status, payload, created_at, updated_at) VALUES (?, ?, NULL, 'waiting', ?, ?, ?)`)
      .run(claimed.id, key, JSON.stringify(claimed), t, t);
    await this.kick(key);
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
    try {
      await this.dispatch(inv, key);
    } catch (e) {
      this.d.log("error", `dispatch ${inv.id}: ${errText(e)}`);
      await this.settle(inv, "failed", errText(e));
      await this.startNext(key);
    }
  }

  private async dispatch(inv: Invocation, key: string) {
    const room = this.d.room();
    if (!room) throw new Error("нет подключения к комнате");
    const agent = this.d.agent(inv.agent_id);
    if (!agent) throw new Error("агент не найден");
    const cfg = this.d.localAgent(agent.handle);
    if (!cfg) throw new Error(`@${agent.handle} не настроен в bb хозяина: нужен проект (страница «Команда» → «Мои агенты»)`);
    const mode = runMode(inv);
    const conv = this.conversation(key);
    let threadId = conv?.thread_id ?? null;
    if (threadId && !(await this.d.threads.alive(threadId))) threadId = null; // archived or deleted: start over

    const { messages } = await room.thread(inv.root_id);
    messages.forEach((m) => this.d.saw?.(m));
    const trigger = messages.find((m) => m.id === inv.message_id);
    if (!trigger) throw new Error(`сообщение ${inv.message_id} не найдено`);
    const dir = this.d.directory();
    const requester = inv.requested_by_kind === "agent" ? `@${dir.agents.find((a) => a.id === inv.requested_by_id)?.handle ?? "агент"}` : `@${dir.members.find((m) => m.id === inv.requested_by_id)?.name ?? "?"}`;

    const attachments: { name: string; path: string }[] = [];
    const files: Record<string, unknown>[] = [];
    for (const f of trigger.files) {
      const up = await this.d.threads.upload(cfg.project_id, await room.download(f.id), f.name, f.mime);
      attachments.push({ name: f.name, path: String(up.path) });
      files.push(up);
    }
    const prompt = buildPrompt({
      agent,
      ownerName: this.d.me()?.name ?? "хозяин",
      channelName: this.d.channelName(inv.channel_id),
      mode,
      requester,
      trigger,
      thread: messages,
      dir,
      attachments,
      seenUpTo: threadId ? (conv?.seen_up_to ?? 0) : 0,
      followUp: !!threadId,
      invocationId: inv.id,
    });
    const input = [{ type: "text", text: prompt, mentions: [] }, ...files];
    const seen = Math.max(...messages.map((m) => m.id));

    if (threadId) {
      // thread_id is recorded before sending, so recovery can look for the prompt there
      this.set(inv.id, { status: "starting", thread_id: threadId });
      await this.d.threads.send(threadId, input);
      this.d.db.prepare(`UPDATE conversations SET seen_up_to = ?, updated_at = ? WHERE key = ?`).run(seen, this.now(), key);
    } else {
      this.set(inv.id, { status: "starting", thread_id: null });
      const project = await this.d.threads.projectHost(cfg.project_id);
      if (!project.exists) throw new Error(`проект ${cfg.project_id} не найден в bb хозяина`);
      const p = cfg.preset ? await this.d.preset(cfg.preset) : null;
      if (cfg.preset && !p) this.d.log("warn", `preset ${cfg.preset} not found; using the agent's own settings`);
      const exec = execution(cfg, { provider: p?.provider, model: p?.model, reasoning: p?.reasoning, permission: p?.permission }, mode, project.hostId);
      const title = `@${agent.handle} · #${this.d.channelName(inv.channel_id)}: ${cut(trigger.text.replace(/\s+/g, " ").replace(/@[\w.-]+\s*/g, "").trim() || "вызов", 60)}`;
      try {
        threadId = await this.d.threads.spawn({
          projectId: cfg.project_id,
          exec,
          input,
          title,
          metadata: { team: { key, mode, agent: agent.handle, channel: this.d.channelName(inv.channel_id), root_id: inv.root_id, invocation: inv.id } },
        });
      } catch (e) {
        if (mode === "guest") throw new Error(`не удалось создать отдельную рабочую копию для вызова не от хозяина (${errText(e)}). Проект агента должен быть git-репозиторием.`);
        throw e;
      }
      this.recordConversation(key, threadId, mode, inv, seen);
    }
    this.set(inv.id, { status: "running", thread_id: threadId });
    try {
      const { invocation } = await room.setStatus(inv.id, "running");
      this.d.sawInvocation?.(invocation);
    } catch (e) {
      this.d.log("warn", `status running for ${inv.id}: ${errText(e)}`); // cosmetic; the outcome is what matters
    }
    this.d.log("run", `${inv.id} @${agent.handle} ${mode} → ${threadId}`);
    this.d.changed?.();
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

  /** The bb thread finished a turn (idle) or failed. */
  async finished(threadId: string, text: string | null, failed: string | null): Promise<void> {
    const run = this.activeOn(threadId);
    if (!run) return;
    const inv = JSON.parse(run.payload) as Invocation;
    await this.settle(inv, failed ? "failed" : "done", failed ?? text ?? "");
    await this.kick(run.conv_key);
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
        `INSERT INTO runs (invocation_id, conv_key, thread_id, status, payload, created_at, updated_at, outcome, reply) VALUES (?, ?, NULL, 'replying', ?, ?, ?, ?, ?)
         ON CONFLICT(invocation_id) DO UPDATE SET status = 'replying', outcome = excluded.outcome, reply = excluded.reply, updated_at = excluded.updated_at`,
      )
      .run(inv.id, conversationKey(inv, runMode(inv)), JSON.stringify(inv), t, t, outcome, reply);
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
    try {
      if (!r.posted_id) {
        if (!agent) throw new RoomHttpError(404, "agent is gone");
        const text = r.outcome === "failed" ? `⚠️ Не получилось: ${r.reply}` : (r.reply ?? "");
        const posted = await room.post({ channel: inv.channel_id, root_id: inv.root_id, as_agent: agent.handle, invocation_id: inv.id, final: true, text });
        this.set(inv.id, { posted_id: posted.message.id });
        this.d.saw?.(posted.message);
        this.d.db.prepare(`UPDATE conversations SET seen_up_to = MAX(seen_up_to, ?) WHERE key = ?`).run(posted.message.id, r.conv_key);
      }
      const { invocation } = await room.setStatus(inv.id, r.outcome, r.outcome === "failed" ? r.reply : null);
      this.d.sawInvocation?.(invocation);
      this.set(inv.id, { status: r.outcome });
      this.d.log(r.outcome, `${inv.id} delivered to the channel`);
      this.d.changed?.();
      return true;
    } catch (e) {
      const permanent = e instanceof RoomHttpError && e.permanent;
      if (permanent || this.now() - r.created_at > GIVE_UP_MS) {
        // The room refused for good (agent removed, call gone) or it has been a day: stop retrying.
        this.set(inv.id, { status: "failed" });
        this.d.log("error", `deliver ${inv.id} gave up: ${errText(e)}`);
        try {
          await room.setStatus(inv.id, "failed", `ответ не доставлен: ${errText(e)}`);
        } catch {
          // best effort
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
   * After a restart or reconnect: finish what was interrupted.
   * - starting without a thread: find the thread spawned for it, else start again
   * - starting with a thread: if the prompt reached it, it is running, else send again
   * - running whose thread is already idle or failed: settle from its output
   * - waiting: start the next of every conversation
   * - replying: deliver
   * - calls the room shows as taken by this owner that are not active here: close them
   */
  async recover(): Promise<void> {
    for (const r of this.d.db.prepare(`SELECT * FROM runs WHERE status = 'starting'`).all() as RunRow[]) {
      const inv = JSON.parse(r.payload) as Invocation;
      try {
        let threadId = r.thread_id;
        if (!threadId) {
          const cfg = this.d.localAgent(this.d.agent(inv.agent_id)?.handle ?? "");
          threadId = cfg ? await this.d.threads.findSpawned(cfg.project_id, inv.id) : null;
          if (threadId) this.recordConversation(r.conv_key, threadId, runMode(inv), inv, inv.message_id);
        } else if (!(await this.d.threads.received(threadId, inv.id))) threadId = null;
        if (threadId) {
          this.set(inv.id, { status: "running", thread_id: threadId });
          this.d.log("recover", `${inv.id} was already started in ${threadId}`);
        } else {
          this.set(inv.id, { status: "waiting", thread_id: null });
          this.d.log("recover", `${inv.id} did not start; queued again`);
        }
      } catch (e) {
        this.d.log("error", `recover ${inv.id}: ${errText(e)}`);
      }
    }
    for (const r of this.d.db.prepare(`SELECT * FROM runs WHERE status = 'running'`).all() as RunRow[]) {
      if (!r.thread_id) continue;
      try {
        const st = await this.d.threads.status(r.thread_id);
        if (st === "idle") await this.finished(r.thread_id, await this.d.threads.output(r.thread_id), null);
        else if (st === "error") await this.finished(r.thread_id, null, "тред bb завершился с ошибкой");
        else if (st === null) await this.finished(r.thread_id, null, "тред bb удалён");
      } catch (e) {
        this.d.log("error", `recover ${r.invocation_id}: ${errText(e)}`);
      }
    }
    for (const r of this.d.db.prepare(`SELECT DISTINCT conv_key FROM runs WHERE status = 'waiting'`).all() as { conv_key: string }[]) await this.kick(r.conv_key);
    await this.deliverPending();
    await this.closeOrphans();
  }

  /**
   * Once a minute: a running call whose thread has been idle (or failed) for a
   * while missed its event; settle it from the thread's output.
   */
  async sweep(): Promise<void> {
    const stale = this.d.db.prepare(`SELECT * FROM runs WHERE status = 'running' AND updated_at < ?`).all(this.now() - 60_000) as RunRow[];
    for (const r of stale) {
      if (!r.thread_id) continue;
      try {
        const st = await this.d.threads.status(r.thread_id);
        if (st === "idle") await this.finished(r.thread_id, await this.d.threads.output(r.thread_id), null);
        else if (st === "error") await this.finished(r.thread_id, null, "тред bb завершился с ошибкой");
        else if (st === null) await this.finished(r.thread_id, null, "тред bb удалён");
      } catch (e) {
        this.d.log("error", `sweep ${r.invocation_id}: ${errText(e)}`);
      }
    }
    await this.deliverPending();
  }

  private async closeOrphans() {
    const me = this.d.me();
    const room = this.d.room();
    if (!me || !room) return;
    let list: Invocation[];
    try {
      list = (await room.invocations()).invocations;
    } catch (e) {
      this.d.log("error", `orphans: ${errText(e)}`);
      return;
    }
    for (const inv of list) {
      if (inv.owner_id !== me.id || (inv.status !== "delivered" && inv.status !== "running")) continue;
      if (this.now() - inv.updated_at < ORPHAN_MS) continue;
      const local = this.run(inv.id);
      if (local && ["waiting", "starting", "running", "replying"].includes(local.status)) continue;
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
