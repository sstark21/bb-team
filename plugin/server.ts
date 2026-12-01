// bb-plugin-team: this bb's seat in the team chat.
//
// - Keeps one outgoing WebSocket to the room server; after a drop it catches
//   up from the last applied event id. Messages are mirrored into the
//   plugin's own SQLite so the «Команда» page opens instantly.
// - Runs @calls of this person's agents: an invocation queued on the server
//   (also while this bb was offline) is claimed here, turned into a bb thread
//   with the channel context (spawn, or send into the thread of the same
//   channel thread), and the thread's final answer goes back to the channel.
// - Safe mode: calls not from the owner run in a fresh worktree with
//   accept-edits, never in a thread the owner started.
//
// Config: ~/.bb/plugins/team/team.env with TEAM_URL and TEAM_TOKEN (0600,
// filled through `bb secret request`). The plugin never prints the token.
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { buildPrompt, channelReply, conversationKey, execution, mentionsMember, runMode, scrubSecrets, teamRules, type LocalAgentConfig, type RunMode } from "./lib/agent";
import { RoomClient, RoomConnection, type Agent, type Channel, type ConnectionStatus, type FileMeta, type Invocation, type Member, type MemberRow, type Message, type RoomEvent, type ServerInfo } from "./lib/client";

export const PLUGIN_VERSION = "0.1.0";
export const TEAM_DIR = join(homedir(), ".bb", "plugins", "team");
export const ENV_FILE = process.env.TEAM_ENV_FILE || join(TEAM_DIR, "team.env");
const MAX_UPLOAD = 25 * 1024 * 1024;

type MsgRow = Omit<Message, "mentions" | "files"> & { mentions: string; files: string };
type ConvRow = { key: string; thread_id: string; mode: RunMode; channel_id: string; root_id: number; agent_id: string; seen_up_to: number; created_at: number; updated_at: number };
type RunRow = { invocation_id: string; conv_key: string; thread_id: string | null; status: "waiting" | "running" | "replying" | "done" | "failed"; payload: string; created_at: number; updated_at: number };
type Snapshot = { me: Member | null; server: ServerInfo | null; channels: Channel[]; members: MemberRow[]; agents: Agent[] };

export type PageMessage = Message & { author: string; reply_count: number; last_reply_at: number | null };
export type PageInvocation = Pick<Invocation, "id" | "agent_id" | "owner_id" | "root_id" | "message_id" | "status" | "error" | "created_at" | "updated_at"> & { agent: string; owner: string; owner_online: boolean };
export type TeamState = {
  configured: boolean;
  url: string | null;
  connection: ConnectionStatus;
  me: Member | null;
  server: ServerInfo | null;
  upgradeNeeded: boolean;
  channels: (Channel & { unread: number })[];
  members: MemberRow[];
  agents: (Agent & { owner: string; mine: boolean; local: LocalAgentConfig | null })[];
  channel: string;
  messages: PageMessage[];
  invocations: PageInvocation[];
};

const fileIn = z.object({ name: z.string().min(1).max(200), mime: z.string().max(100), dataBase64: z.string() });
export const rpcContract = defineRpcContract({
  state: { input: z.object({ channel: z.string().optional() }).strict(), output: z.custom<TeamState>() },
  thread: { input: z.object({ rootId: z.number().int() }).strict(), output: z.object({ messages: z.array(z.custom<PageMessage>()), invocations: z.array(z.custom<PageInvocation>()) }) },
  post: {
    input: z.object({ channel: z.string(), text: z.string().max(20_000), rootId: z.number().int().nullable().optional(), files: z.array(fileIn).max(10).optional() }).strict(),
    output: z.object({ messageId: z.number(), skipped: z.array(z.object({ handle: z.string(), reason: z.string() })), invoked: z.array(z.string()) }),
  },
  markRead: { input: z.object({ channel: z.string() }).strict(), output: z.object({ ok: z.boolean() }) },
  file: { input: z.object({ id: z.string() }).strict(), output: z.object({ name: z.string(), mime: z.string(), dataBase64: z.string() }) },
  projects: { input: z.object({}).strict(), output: z.object({ projects: z.array(z.object({ id: z.string(), name: z.string() })), presets: z.array(z.object({ name: z.string(), label: z.string() })) }) },
  saveAgent: {
    input: z
      .object({
        handle: z.string(),
        title: z.string().max(200).optional(),
        projectId: z.string(),
        preset: z.string().nullable().optional(),
        policy: z.enum(["all", "owner"]).optional(),
        channels: z.array(z.string()).optional(),
      })
      .strict(),
    output: z.object({ message: z.string() }),
  },
  removeAgent: { input: z.object({ handle: z.string() }).strict(), output: z.object({ message: z.string() }) },
  reconnect: { input: z.object({}).strict(), output: z.object({ message: z.string() }) },
});

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

export function readEnvFile(path: string): Record<string, string> {
  try {
    const out: Record<string, string> = {};
    for (const line of readFileSync(path, "utf8").split("\n")) {
      const m = line.match(/^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*?)\s*$/);
      if (m) out[m[1]!] = m[2]!.replace(/^["'](.*)["']$/, "$1");
    }
    return out;
  } catch {
    return {};
  }
}

const cliPath = process.env.BB_CLI || "bb";
function bbCli(args: string[]): Promise<string> {
  return new Promise((ok, fail) =>
    execFile(cliPath, args, { timeout: 30_000, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => (error ? fail(new Error((stderr || error.message).trim())) : ok(stdout))),
  );
}
type PresetDef = { label: string; provider: string; model: string; reasoning: string; permission: string };
async function loadPresets(): Promise<Record<string, PresetDef>> {
  try {
    return JSON.parse(await bbCli(["presets", "list", "--json"])) as Record<string, PresetDef>;
  } catch {
    return {}; // the presets plugin is optional
  }
}

export default function teamPlugin(bb: BbPluginApi) {
  const db = bb.storage.database();
  bb.storage.migrate(db, [
    `CREATE TABLE messages (id INTEGER PRIMARY KEY, channel_id TEXT NOT NULL, root_id INTEGER, author_kind TEXT NOT NULL, author_id TEXT NOT NULL, text TEXT NOT NULL, mentions TEXT NOT NULL, files TEXT NOT NULL, invocation_id TEXT, created_at INTEGER NOT NULL)`,
    `CREATE INDEX messages_channel ON messages (channel_id, root_id, id)`,
    `CREATE TABLE invocations (id TEXT PRIMARY KEY, root_id INTEGER NOT NULL, owner_id TEXT NOT NULL, status TEXT NOT NULL, json TEXT NOT NULL, updated_at INTEGER NOT NULL)`,
    `CREATE TABLE local_agents (handle TEXT PRIMARY KEY, project_id TEXT NOT NULL, preset TEXT, provider_id TEXT, model TEXT, reasoning TEXT, permission TEXT, created_at INTEGER NOT NULL)`,
    `CREATE TABLE conversations (key TEXT PRIMARY KEY, thread_id TEXT NOT NULL, mode TEXT NOT NULL, channel_id TEXT NOT NULL, root_id INTEGER NOT NULL, agent_id TEXT NOT NULL, seen_up_to INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`,
    `CREATE INDEX conversations_thread ON conversations (thread_id)`,
    `CREATE TABLE runs (invocation_id TEXT PRIMARY KEY, conv_key TEXT NOT NULL, thread_id TEXT, status TEXT NOT NULL, payload TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`,
    `CREATE TABLE log (at INTEGER NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL)`,
    `ALTER TABLE runs ADD COLUMN outcome TEXT`,
    `ALTER TABLE runs ADD COLUMN reply TEXT`,
    `ALTER TABLE runs ADD COLUMN posted_id INTEGER`,
  ]);

  // ---------------------------------------------------------------- config and state

  const config = () => {
    const env = readEnvFile(ENV_FILE);
    return env.TEAM_URL && env.TEAM_TOKEN ? { url: env.TEAM_URL.replace(/\/+$/, ""), token: env.TEAM_TOKEN } : null;
  };
  let client: RoomClient | null = null;
  let conn: RoomConnection | null = null;
  let connection: ConnectionStatus = { state: "offline", error: "not started", since: Date.now() };
  let online: string[] = [];
  let snap: Snapshot = { me: null, server: null, channels: [], members: [], agents: [] };
  let cursor = 0;
  let lastPublish = 0;
  let publishTimer: ReturnType<typeof setTimeout> | null = null;

  const log = (kind: string, text: string) => {
    db.prepare(`INSERT INTO log (at, kind, text) VALUES (?, ?, ?)`).run(Date.now(), kind, cut(text, 2000));
    db.prepare(`DELETE FROM log WHERE at < ?`).run(Date.now() - 14 * 86400_000);
    if (kind === "error") bb.log.warn(text);
  };

  /** Tell open pages to refetch; coalesced to at most ~4 per second. */
  const changed = () => {
    if (publishTimer) return;
    const wait = Math.max(0, 250 - (Date.now() - lastPublish));
    publishTimer = setTimeout(() => {
      publishTimer = null;
      lastPublish = Date.now();
      bb.realtime.publish("changed", { at: lastPublish });
    }, wait);
  };

  const saveSnap = async () => bb.storage.kv.set("snapshot", snap);
  const saveCursor = async (id: number) => {
    cursor = Math.max(cursor, id);
    await bb.storage.kv.set("cursor", cursor);
  };

  const decode = (r: MsgRow): Message => ({ ...r, mentions: JSON.parse(r.mentions), files: JSON.parse(r.files) });
  const upsertMessage = (m: Message) =>
    db
      .prepare(
        `INSERT INTO messages (id, channel_id, root_id, author_kind, author_id, text, mentions, files, invocation_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET text = excluded.text, mentions = excluded.mentions, files = excluded.files`,
      )
      .run(m.id, m.channel_id, m.root_id, m.author_kind, m.author_id, m.text, JSON.stringify(m.mentions), JSON.stringify(m.files), m.invocation_id, m.created_at);
  const upsertInvocation = (i: Invocation) =>
    db
      .prepare(`INSERT INTO invocations (id, root_id, owner_id, status, json, updated_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET status = excluded.status, json = excluded.json, updated_at = excluded.updated_at WHERE excluded.updated_at >= invocations.updated_at`)
      .run(i.id, i.root_id, i.owner_id, i.status, JSON.stringify(i), i.updated_at);
  const localMessage = (id: number) => {
    const r = db.prepare(`SELECT * FROM messages WHERE id = ?`).get(id) as MsgRow | undefined;
    return r ? decode(r) : null;
  };

  const agentById = (id: string) => snap.agents.find((a) => a.id === id) ?? null;
  const memberById = (id: string) => snap.members.find((m) => m.id === id) ?? null;
  const authorOf = (m: Pick<Message, "author_kind" | "author_id">) => (m.author_kind === "agent" ? `@${agentById(m.author_id)?.handle ?? "агент"}` : `@${memberById(m.author_id)?.name ?? "?"}`);
  const channelById = (id: string) => snap.channels.find((c) => c.id === id) ?? null;
  const localAgent = (handle: string) => (db.prepare(`SELECT * FROM local_agents WHERE handle = ?`).get(handle) as LocalAgentConfig | undefined) ?? null;

  // ---------------------------------------------------------------- sync

  /** Full reload from REST: directory and the last messages of every channel. */
  async function resync() {
    if (!client) return;
    const st = await client.state();
    snap = { me: st.me, server: st.server, channels: st.channels, members: st.members, agents: st.agents };
    online = st.members.filter((m) => m.online).map((m) => m.id);
    for (const ch of st.channels) {
      const { messages } = await client.messages(ch.name, { limit: 500, replies: true });
      db.transaction(() => messages.forEach(upsertMessage))();
    }
    const { invocations } = await client.invocations();
    db.transaction(() => invocations.forEach(upsertInvocation))();
    await saveSnap();
    await saveCursor(st.last_event_id);
    if (!(await bb.storage.kv.get("readInit"))) {
      for (const ch of st.channels) await bb.storage.kv.set(`read:${ch.id}`, st.last_event_id ? maxMessageId(ch.id) : 0);
      await bb.storage.kv.set("readInit", true);
    }
    changed();
  }
  const maxMessageId = (channelId: string) => ((db.prepare(`SELECT MAX(id) id FROM messages WHERE channel_id = ?`).get(channelId) as { id: number | null }).id ?? 0) as number;

  async function applyEvent(e: RoomEvent) {
    if (e.id <= cursor) return;
    const p = e.payload as Record<string, unknown>;
    switch (e.type) {
      case "message.created": {
        const m = p.message as Message;
        upsertMessage(m);
        await maybePush(m);
        break;
      }
      case "invocation.updated": {
        const inv = p.invocation as Invocation;
        upsertInvocation(inv);
        if (snap.me && inv.owner_id === snap.me.id && inv.status === "queued") void handleInvocation(inv);
        break;
      }
      case "agent.updated": {
        const a = p.agent as Agent;
        snap.agents = [...snap.agents.filter((x) => x.id !== a.id), a].sort((x, y) => x.handle.localeCompare(y.handle));
        await saveSnap();
        break;
      }
      case "channel.updated": {
        const c = p.channel as Channel;
        snap.channels = [...snap.channels.filter((x) => x.id !== c.id), c].sort((x, y) => x.name.localeCompare(y.name));
        await saveSnap();
        break;
      }
      case "member.updated": {
        const m = p.member as Member;
        const row: MemberRow = { id: m.id, name: m.name, revoked: !!m.revoked_at, online: online.includes(m.id) };
        snap.members = [...snap.members.filter((x) => x.id !== m.id), row].sort((x, y) => x.name.localeCompare(y.name));
        await saveSnap();
        break;
      }
    }
    await saveCursor(e.id);
    changed();
  }

  /** Push to this person's devices when a fresh message names them. */
  async function maybePush(m: Message) {
    const me = snap.me;
    if (!me || m.author_kind === "member" && m.author_id === me.id) return;
    if (!mentionsMember(m, me.name) || Date.now() - m.created_at > 10 * 60_000) return;
    const ch = channelById(m.channel_id);
    try {
      await bb.sdk.plugins.callRpc({
        pluginId: "push-notifications",
        method: "notifications.send",
        input: { title: cut(`${authorOf(m)} в #${ch?.name ?? "канале"}`, 80), body: cut(m.text.replace(/\s+/g, " "), 180) },
        outputSchema: z.unknown(),
      });
    } catch (e) {
      bb.log.warn(`push failed: ${errText(e)}`);
    }
  }

  // ---------------------------------------------------------------- invocations

  const inFlight = new Set<string>();

  async function handleInvocation(inv: Invocation) {
    if (!client || !snap.me || inv.owner_id !== snap.me.id || inFlight.has(inv.id)) return;
    if (db.prepare(`SELECT 1 FROM runs WHERE invocation_id = ?`).get(inv.id)) return;
    inFlight.add(inv.id);
    try {
      const { claimed, invocation } = await client.claim(inv.id);
      if (!claimed) return; // another seat of the same owner took it, or it is already done
      upsertInvocation(invocation);
      await startRun(invocation);
    } catch (e) {
      log("error", `invocation ${inv.id}: ${errText(e)}`);
      await failInvocation(inv, errText(e));
    } finally {
      inFlight.delete(inv.id);
      changed();
    }
  }

  /**
   * Record the outcome of a call and deliver it to the channel. The outcome is
   * stored first (status `replying`), so a reply survives a room outage or a
   * plugin restart and is retried by deliverPending(); a posted reply is never
   * posted twice.
   */
  async function settle(inv: Invocation, outcome: "done" | "failed", text: string, threadId: string | null = null) {
    const now = Date.now();
    db.prepare(
      `INSERT INTO runs (invocation_id, conv_key, thread_id, status, payload, created_at, updated_at, outcome, reply) VALUES (?, '', ?, 'replying', ?, ?, ?, ?, ?)
       ON CONFLICT(invocation_id) DO UPDATE SET status = 'replying', outcome = excluded.outcome, reply = excluded.reply, updated_at = excluded.updated_at`,
    ).run(inv.id, threadId, JSON.stringify(inv), now, now, outcome, text);
    await deliver(inv.id);
  }

  async function failInvocation(inv: Invocation, error: string) {
    await settle(inv, "failed", cut(scrubSecrets(error), 500));
  }

  async function deliver(invocationId: string): Promise<boolean> {
    const r = db.prepare(`SELECT * FROM runs WHERE invocation_id = ?`).get(invocationId) as (RunRow & { outcome: "done" | "failed"; reply: string; posted_id: number | null }) | undefined;
    if (!r || r.status !== "replying" || !client) return false;
    const inv = JSON.parse(r.payload) as Invocation;
    const agent = agentById(inv.agent_id);
    try {
      if (!r.posted_id && agent) {
        const text = r.outcome === "failed" ? `⚠️ Не получилось: ${r.reply}` : r.reply;
        const posted = await client.post({ channel: inv.channel_id, root_id: inv.root_id, as_agent: agent.handle, invocation_id: inv.id, text });
        db.prepare(`UPDATE runs SET posted_id = ? WHERE invocation_id = ?`).run(posted.message.id, inv.id);
        upsertMessage(posted.message);
        if (r.conv_key) db.prepare(`UPDATE conversations SET seen_up_to = MAX(seen_up_to, ?) WHERE key = ?`).run(posted.message.id, r.conv_key);
      }
      upsertInvocation((await client.setStatus(inv.id, r.outcome, r.outcome === "failed" ? r.reply : null)).invocation);
      db.prepare(`UPDATE runs SET status = ?, updated_at = ? WHERE invocation_id = ?`).run(r.outcome, Date.now(), inv.id);
      log(r.outcome, `${inv.id} delivered to the channel`);
      changed();
      return true;
    } catch (e) {
      log("error", `deliver ${inv.id} (will retry): ${errText(e)}`);
      return false;
    }
  }

  async function deliverPending() {
    for (const r of db.prepare(`SELECT invocation_id FROM runs WHERE status = 'replying' ORDER BY updated_at`).all() as { invocation_id: string }[]) await deliver(r.invocation_id);
  }

  async function startRun(inv: Invocation) {
    const agent = agentById(inv.agent_id) ?? (await client!.state()).agents.find((a) => a.id === inv.agent_id);
    if (!agent) throw new Error("агент не найден на сервере");
    const cfg = localAgent(agent.handle);
    if (!cfg) throw new Error(`@${agent.handle} не настроен в bb хозяина: нужен проект (страница «Команда» → «Мои агенты»)`);
    const mode = runMode(inv);
    const key = conversationKey(inv, mode);
    const conv = db.prepare(`SELECT * FROM conversations WHERE key = ?`).get(key) as ConvRow | undefined;
    // One turn at a time per bb thread: a call that arrives while the thread works waits for its idle.
    const busy = conv && db.prepare(`SELECT 1 FROM runs WHERE conv_key = ? AND status = 'running'`).get(key);
    db.prepare(`INSERT INTO runs (invocation_id, conv_key, thread_id, status, payload, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`).run(
      inv.id,
      key,
      conv?.thread_id ?? null,
      "waiting",
      JSON.stringify(inv),
      Date.now(),
      Date.now(),
    );
    if (busy) {
      log("queue", `${inv.id} waits for ${conv!.thread_id}`);
      return;
    }
    await dispatchRun(inv, agent, cfg, mode, key);
  }

  async function dispatchRun(inv: Invocation, agent: Agent, cfg: LocalAgentConfig, mode: RunMode, key: string) {
    const c = client!;
    const conv = db.prepare(`SELECT * FROM conversations WHERE key = ?`).get(key) as ConvRow | undefined;
    // A deleted or archived bb thread starts a new conversation.
    let threadId = conv?.thread_id ?? null;
    if (threadId) {
      const [t] = (await bb.sdk.threads.list({ threadIds: [threadId] } as never).catch(() => [])) as { archivedAt?: number | null }[];
      if (!t || t.archivedAt) threadId = null;
    }
    const { messages } = await c.thread(inv.root_id);
    messages.forEach(upsertMessage);
    const trigger = messages.find((m) => m.id === inv.message_id) ?? localMessage(inv.message_id);
    if (!trigger) throw new Error(`сообщение ${inv.message_id} не найдено`);
    const channel = channelById(inv.channel_id);
    const requester = authorOf({ author_kind: inv.requested_by_kind, author_id: inv.requested_by_id });

    // Attachments of the triggering message → bb project attachments of the agent's project.
    const attachments: { name: string; path: string }[] = [];
    const inputs: Record<string, unknown>[] = [];
    for (const f of trigger.files) {
      const bytes = await c.download(f.id);
      const up = await bb.sdk.projects.attachments.upload({ projectId: cfg.project_id, clientFile: bytes, filename: f.name, mimeType: f.mime });
      attachments.push({ name: f.name, path: up.path });
      inputs.push(up as unknown as Record<string, unknown>);
    }

    const prompt = buildPrompt({
      agent,
      ownerName: snap.me!.name,
      channelName: channel?.name ?? inv.channel_id,
      mode,
      requester,
      trigger,
      thread: messages,
      dir: { members: snap.members, agents: snap.agents },
      attachments,
      seenUpTo: threadId ? (conv?.seen_up_to ?? 0) : 0,
      followUp: !!threadId,
    });
    const input = [{ type: "text", text: prompt, mentions: [] }, ...inputs];
    const seen = Math.max(...messages.map((m) => m.id));

    if (threadId) {
      await bb.sdk.threads.send({ threadId, mode: "auto", input } as never);
      db.prepare(`UPDATE conversations SET seen_up_to = ?, updated_at = ? WHERE key = ?`).run(seen, Date.now(), key);
    } else {
      const presets = cfg.preset ? await loadPresets() : {};
      const p = cfg.preset ? presets[cfg.preset] : undefined;
      if (cfg.preset && !p) log("warn", `preset ${cfg.preset} not found; using the agent's own settings`);
      const project = (await bb.sdk.projects.get({ projectId: cfg.project_id } as never).catch(() => null)) as { name?: string; sources?: { hostId?: string; isDefault?: boolean }[] } | null;
      if (!project) throw new Error(`проект ${cfg.project_id} не найден в bb хозяина`);
      const source = project.sources?.find((s) => s.isDefault) ?? project.sources?.[0];
      const exec = execution(cfg, { provider: p?.provider, model: p?.model, reasoning: p?.reasoning, permission: p?.permission }, mode, source?.hostId ?? null);
      const title = `@${agent.handle} · #${channel?.name ?? "team"}: ${cut(trigger.text.replace(/\s+/g, " ").replace(/@[\w.-]+\s*/g, "").trim() || "вызов", 60)}`;
      let thread: { id: string };
      try {
        thread = (await bb.sdk.threads.spawn({
          projectId: cfg.project_id,
          ...exec,
          input,
          title,
          pluginMetadata: { team: { key, mode, agent: agent.handle, channel: channel?.name ?? null, root_id: inv.root_id } },
        } as never)) as { id: string };
      } catch (e) {
        if (mode === "guest") throw new Error(`не удалось создать отдельную рабочую копию для вызова не от хозяина (${errText(e)}). Проект агента должен быть git-репозиторием.`);
        throw e;
      }
      threadId = thread.id;
      db.prepare(
        `INSERT INTO conversations (key, thread_id, mode, channel_id, root_id, agent_id, seen_up_to, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET thread_id = excluded.thread_id, seen_up_to = excluded.seen_up_to, updated_at = excluded.updated_at`,
      ).run(key, threadId, mode, inv.channel_id, inv.root_id, inv.agent_id, seen, Date.now(), Date.now());
    }
    db.prepare(`UPDATE runs SET status = 'running', thread_id = ?, updated_at = ? WHERE invocation_id = ?`).run(threadId, Date.now(), inv.id);
    const fresh = await c.setStatus(inv.id, "running");
    upsertInvocation(fresh.invocation);
    log("run", `${inv.id} @${agent.handle} ${mode} → ${threadId}`);
  }

  /** The thread finished a turn: post the answer of the oldest running call, then start the next waiting one. */
  async function finishRun(threadId: string, text: string | null, failed: string | null) {
    const run = db.prepare(`SELECT * FROM runs WHERE thread_id = ? AND status = 'running' ORDER BY created_at LIMIT 1`).get(threadId) as RunRow | undefined;
    if (!run) return;
    const inv = JSON.parse(run.payload) as Invocation;
    await settle(inv, failed ? "failed" : "done", failed ? cut(scrubSecrets(failed), 500) : channelReply(text), threadId);
    await nextWaiting(run.conv_key);
    changed();
  }

  async function nextWaiting(key: string) {
    const next = db.prepare(`SELECT * FROM runs WHERE conv_key = ? AND status = 'waiting' ORDER BY created_at LIMIT 1`).get(key) as RunRow | undefined;
    if (!next) return;
    const inv = JSON.parse(next.payload) as Invocation;
    const agent = agentById(inv.agent_id);
    const cfg = agent && localAgent(agent.handle);
    try {
      if (!agent || !cfg) throw new Error("агент больше не настроен");
      await dispatchRun(inv, agent, cfg, runMode(inv), key);
    } catch (e) {
      await failInvocation(inv, errText(e));
      await nextWaiting(key);
    }
  }

  bb.events.on("thread.idle", async ({ thread, lastAssistantText }) => {
    await finishRun((thread as { id: string }).id, lastAssistantText ?? null, null);
  });
  bb.events.on("thread.failed", async ({ thread, error }) => {
    await finishRun((thread as { id: string }).id, null, error ?? "тред bb упал");
  });

  /**
   * Calls the room still shows as taken or running while this bb no longer
   * works on them (lost before replies were stored durably, or the local
   * plugin data was reset): close them with a note so nobody waits forever.
   */
  async function reconcileOrphans() {
    if (!client || !snap.me) return;
    const active = new Set((db.prepare(`SELECT invocation_id FROM runs WHERE status IN ('waiting', 'running', 'replying')`).all() as { invocation_id: string }[]).map((r) => r.invocation_id));
    const { invocations } = await client.invocations();
    for (const inv of invocations) {
      if (inv.owner_id !== snap.me.id || !["delivered", "running"].includes(inv.status) || active.has(inv.id) || inFlight.has(inv.id)) continue;
      if (Date.now() - inv.updated_at < 120_000) continue;
      log("orphan", `${inv.id} was ${inv.status} on the server but not active here`);
      await failInvocation(inv, "вызов прервался в bb хозяина (перезапуск). Повторите @, если ответ ещё нужен.");
    }
  }

  /** After a restart: runs whose thread went idle while the plugin was down. */
  async function reconcileRuns() {
    const running = db.prepare(`SELECT * FROM runs WHERE status = 'running'`).all() as RunRow[];
    for (const r of running) {
      if (!r.thread_id) continue;
      try {
        const t = (await bb.sdk.threads.get({ threadId: r.thread_id } as never)) as { status?: string };
        if (t.status === "idle") {
          const out = await bb.sdk.threads.output({ threadId: r.thread_id });
          await finishRun(r.thread_id, out.output, null);
        } else if (t.status === "error") await finishRun(r.thread_id, null, "тред bb завершился с ошибкой");
      } catch (e) {
        log("error", `reconcile ${r.invocation_id}: ${errText(e)}`);
      }
    }
    await reconcileOrphans().catch((e) => log("error", `reconcile orphans: ${errText(e)}`));
  }

  // ---------------------------------------------------------------- agent tool and instructions

  bb.agents.registerTool({
    name: "team_post",
    description: "Post an intermediate message into the team chat thread this bb thread answers (the final answer is posted automatically).",
    instructions: "team_post sends text to the team channel thread that called you. Use it only for short progress notes or questions to the people there.",
    presentation: { label: { pending: "Пишу в канал команды", completed: "Написал в канал команды" } },
    parameters: z.object({ text: z.string().min(1).max(8000) }),
    async execute({ text }, { threadId }) {
      const conv = db.prepare(`SELECT * FROM conversations WHERE thread_id = ?`).get(threadId) as ConvRow | undefined;
      if (!conv || !client) return { content: [{ type: "text", text: "This thread is not connected to a team chat thread." }], isError: true };
      const agent = agentById(conv.agent_id);
      if (!agent) return { content: [{ type: "text", text: "Agent not found." }], isError: true };
      const run = db.prepare(`SELECT invocation_id FROM runs WHERE thread_id = ? AND status = 'running' ORDER BY created_at LIMIT 1`).get(threadId) as { invocation_id: string } | undefined;
      const r = await client.post({ channel: conv.channel_id, root_id: conv.root_id, as_agent: agent.handle, invocation_id: run?.invocation_id ?? null, text: scrubSecrets(text) });
      upsertMessage(r.message);
      db.prepare(`UPDATE conversations SET seen_up_to = MAX(seen_up_to, ?) WHERE key = ?`).run(r.message.id, conv.key);
      changed();
      return `posted message ${r.message.id}`;
    },
  });

  bb.agents.configure((ctx) => {
    const team = (ctx.pluginMetadata as { team?: { mode?: unknown; agent?: unknown } }).team;
    if (!team || typeof team !== "object") return { tools: [], skills: ["team"] };
    const mode: RunMode = team.mode === "owner" ? "owner" : "guest";
    const handle = typeof team.agent === "string" && /^[a-z0-9_.-]+$/.test(team.agent) ? team.agent : "…";
    // Only rules that are safe even if the thread's agent edited its own metadata.
    const conv = db.prepare(`SELECT mode FROM conversations WHERE thread_id = ?`).get(ctx.thread.id) as { mode: RunMode } | undefined;
    return { tools: ["team_post"], skills: ["team"], instructions: teamRules(snap.me?.name ?? "хозяин", conv?.mode ?? mode).replace("@…", `@${handle}`) };
  });

  // ---------------------------------------------------------------- connection service

  async function connect(signal?: AbortSignal) {
    conn?.stop();
    const cfg = config();
    if (!cfg) {
      client = null;
      connection = { state: "offline", error: `нет ${ENV_FILE} с TEAM_URL и TEAM_TOKEN`, since: Date.now() };
      changed();
      return;
    }
    client = new RoomClient(cfg.url, cfg.token);
    snap = ((await bb.storage.kv.get<Snapshot>("snapshot")) as Snapshot | null) ?? snap;
    cursor = ((await bb.storage.kv.get<number>("cursor")) as number | null) ?? 0;
    if (!cursor) {
      try {
        await resync();
      } catch (e) {
        log("error", `initial sync: ${errText(e)}`);
      }
    }
    conn = new RoomConnection(cfg.url, cfg.token, {
      cursor: () => cursor,
      onEvent: applyEvent,
      onInvocations: async (items) => {
        for (const inv of items) await handleInvocation(inv);
      },
      onPresence: (ids) => {
        online = ids;
        snap.members = snap.members.map((m) => ({ ...m, online: ids.includes(m.id) }));
        changed();
      },
      onReady: (info) => {
        snap.me = info.me;
        snap.server = info.server;
        if (info.me) void bb.storage.kv.set("snapshot", snap);
        log("connect", `online as ${info.me.name}, cursor ${cursor}, server last ${info.last_event_id}`);
        void deliverPending().then(reconcileRuns);
        // the directory could have changed while we were away (presence is not an event)
        void client?.state().then((st) => {
          snap = { ...snap, channels: st.channels, members: st.members, agents: st.agents };
          online = st.members.filter((m) => m.online).map((m) => m.id);
          changed();
        }).catch(() => {});
      },
      onReset: async () => {
        await bb.storage.kv.set("cursor", 0);
        cursor = 0;
        await resync();
      },
      onStatus: (s) => {
        connection = s;
        changed();
      },
      log: (s) => bb.log.info(s),
    }).start();
    signal?.addEventListener("abort", () => conn?.stop());
  }

  bb.background.service("room", {
    async start(signal) {
      await connect(signal);
      // Fallback: if the socket stays down, still pick up queued calls every minute.
      while (!signal.aborted) {
        await new Promise((r) => {
          const t = setTimeout(r, 60_000);
          signal.addEventListener("abort", () => (clearTimeout(t), r(null)), { once: true });
        });
        if (signal.aborted || !client) continue;
        await deliverPending();
        if (conn?.status.state === "online") continue;
        try {
          const { events } = await client.events(cursor, 500);
          for (const e of events) await applyEvent(e);
          for (const inv of (await client.pending()).invocations) await handleInvocation(inv);
        } catch (e) {
          bb.log.info(`poll fallback: ${errText(e)}`);
        }
      }
    },
  });

  // ---------------------------------------------------------------- page RPC

  const pageMessage = (m: Message, replies?: { n: number; last: number | null }): PageMessage => ({ ...m, author: authorOf(m), reply_count: replies?.n ?? 0, last_reply_at: replies?.last ?? null });
  const pageInvocation = (i: Invocation): PageInvocation => ({
    id: i.id,
    agent_id: i.agent_id,
    owner_id: i.owner_id,
    root_id: i.root_id,
    message_id: i.message_id,
    status: i.status,
    error: i.error,
    created_at: i.created_at,
    updated_at: i.updated_at,
    agent: agentById(i.agent_id)?.handle ?? "?",
    owner: memberById(i.owner_id)?.name ?? "?",
    owner_online: online.includes(i.owner_id),
  });
  const channelOf = (name: string) => snap.channels.find((c) => c.name === name.replace(/^#/, "")) ?? null;
  const unread = async (ch: Channel) => {
    const read = ((await bb.storage.kv.get<number>(`read:${ch.id}`)) as number | null) ?? 0;
    const me = snap.me?.id ?? "";
    return (db.prepare(`SELECT COUNT(*) n FROM messages WHERE channel_id = ? AND id > ? AND NOT (author_kind = 'member' AND author_id = ?)`).get(ch.id, read, me) as { n: number }).n;
  };
  const totalUnread = async () => {
    let n = 0;
    for (const ch of snap.channels) n += await unread(ch);
    return n;
  };

  bb.rpc.register(rpcContract, {
    state: async ({ channel }) => {
      const cfg = config();
      const ch = channelOf(channel ?? "general") ?? snap.channels[0] ?? null;
      let messages: PageMessage[] = [];
      let invocations: PageInvocation[] = [];
      if (ch) {
        const roots = (db.prepare(`SELECT * FROM (SELECT * FROM messages WHERE channel_id = ? AND root_id IS NULL ORDER BY id DESC LIMIT 200) ORDER BY id`).all(ch.id) as MsgRow[]).map(decode);
        const counts = new Map(
          (db.prepare(`SELECT root_id, COUNT(*) n, MAX(created_at) last FROM messages WHERE channel_id = ? AND root_id IS NOT NULL GROUP BY root_id`).all(ch.id) as { root_id: number; n: number; last: number }[]).map((r) => [r.root_id, r]),
        );
        messages = roots.map((m) => pageMessage(m, counts.get(m.id)));
        const first = roots[0]?.id ?? 0;
        invocations = (db.prepare(`SELECT json FROM invocations WHERE root_id >= ? ORDER BY updated_at`).all(first) as { json: string }[])
          .map((r) => JSON.parse(r.json) as Invocation)
          .filter((i) => i.channel_id === ch.id)
          .map(pageInvocation);
      }
      const channels = [];
      for (const c of snap.channels) channels.push({ ...c, unread: await unread(c) });
      const min = snap.server?.minPluginVersion ?? "0.0.0";
      return {
        configured: !!cfg,
        url: cfg?.url ?? null,
        connection,
        me: snap.me,
        server: snap.server,
        upgradeNeeded: min.localeCompare(PLUGIN_VERSION, undefined, { numeric: true }) > 0,
        channels,
        members: snap.members.map((m) => ({ ...m, online: online.includes(m.id) })),
        agents: snap.agents
          .filter((a) => !a.removed_at)
          .map((a) => ({ ...a, owner: memberById(a.owner_id)?.name ?? "?", mine: a.owner_id === snap.me?.id, local: a.owner_id === snap.me?.id ? localAgent(a.handle) : null })),
        channel: ch?.name ?? "general",
        messages,
        invocations,
      };
    },
    thread: async ({ rootId }) => {
      if (client) {
        try {
          const r = await client.thread(rootId);
          db.transaction(() => {
            r.messages.forEach(upsertMessage);
            r.invocations.forEach(upsertInvocation);
          })();
        } catch {
          // offline: show the local copy
        }
      }
      const msgs = (db.prepare(`SELECT * FROM messages WHERE id = ? OR root_id = ? ORDER BY id`).all(rootId, rootId) as MsgRow[]).map(decode).map((m) => pageMessage(m));
      const invs = (db.prepare(`SELECT json FROM invocations WHERE root_id = ? ORDER BY updated_at`).all(rootId) as { json: string }[]).map((r) => pageInvocation(JSON.parse(r.json)));
      return { messages: msgs, invocations: invs };
    },
    post: async ({ channel, text, rootId, files }) => {
      if (!client) throw new Error("нет подключения к комнате: настройте team.env");
      const ids: string[] = [];
      for (const f of files ?? []) {
        const bytes = Buffer.from(f.dataBase64, "base64");
        if (bytes.length > MAX_UPLOAD) throw new Error(`${f.name}: больше 25 МБ`);
        ids.push((await client.upload(new Uint8Array(bytes), f.name, f.mime || "application/octet-stream")).file.id);
      }
      const r = await client.post({ channel: channel.replace(/^#/, ""), text, root_id: rootId ?? null, file_ids: ids });
      upsertMessage(r.message);
      r.invocations.forEach(upsertInvocation);
      const ch = channelById(r.message.channel_id);
      if (ch) await bb.storage.kv.set(`read:${ch.id}`, r.message.id);
      changed();
      return { messageId: r.message.id, skipped: r.skipped, invoked: r.invocations.map((i) => agentById(i.agent_id)?.handle ?? i.agent_id) };
    },
    markRead: async ({ channel }) => {
      const ch = channelOf(channel);
      if (ch) await bb.storage.kv.set(`read:${ch.id}`, maxMessageId(ch.id));
      changed();
      return { ok: true };
    },
    file: async ({ id }) => {
      if (!client) throw new Error("нет подключения к комнате");
      const row = db.prepare(`SELECT files FROM messages WHERE files LIKE ? LIMIT 1`).get(`%"${id.replace(/[^a-z0-9_]/g, "")}"%`) as { files: string } | undefined;
      const meta = row ? (JSON.parse(row.files) as FileMeta[]).find((f) => f.id === id) : undefined;
      const bytes = await client.download(id);
      return { name: meta?.name ?? id, mime: meta?.mime ?? "application/octet-stream", dataBase64: Buffer.from(bytes).toString("base64") };
    },
    projects: async () => {
      const list = (await bb.sdk.projects.list()) as { id: string; name: string }[];
      const presets = await loadPresets();
      return { projects: list.map((p) => ({ id: p.id, name: p.name })), presets: Object.entries(presets).map(([name, p]) => ({ name, label: p.label })) };
    },
    saveAgent: async ({ handle, title, projectId, preset, policy, channels }) => {
      if (!client || !snap.me) throw new Error("нет подключения к комнате");
      handle = handle.trim().toLowerCase().replace(/^@/, "");
      const existing = snap.agents.find((a) => a.handle === handle && !a.removed_at);
      if (existing && existing.owner_id !== snap.me.id) throw new Error(`@${handle} уже занят другим участником`);
      const a = existing ? (await client.updateAgent(handle, { title: title ?? existing.title, ...(policy ? { policy } : {}) })).agent : (await client.addAgent(handle, title ?? "")).agent;
      if (!existing && policy) await client.updateAgent(handle, { policy });
      db.prepare(
        `INSERT INTO local_agents (handle, project_id, preset, provider_id, model, reasoning, permission, created_at) VALUES (?, ?, ?, NULL, NULL, NULL, NULL, ?)
         ON CONFLICT(handle) DO UPDATE SET project_id = excluded.project_id, preset = excluded.preset`,
      ).run(a.handle, projectId, preset ?? null, Date.now());
      if (channels) {
        for (const ch of snap.channels) {
          const want = channels.includes(ch.name);
          const has = ch.agent_ids.includes(a.id);
          if (want !== has) await client.setChannelAgent(ch.name, a.handle, want);
        }
      }
      changed();
      return { message: `@${a.handle} сохранён` };
    },
    removeAgent: async ({ handle }) => {
      if (!client) throw new Error("нет подключения к комнате");
      await client.removeAgent(handle);
      db.prepare(`DELETE FROM local_agents WHERE handle = ?`).run(handle);
      changed();
      return { message: `@${handle} удалён` };
    },
    reconnect: async () => {
      await connect();
      return { message: "переподключаюсь" };
    },
  });

  // ---------------------------------------------------------------- CLI

  const usage = [
    "bb team status                          connection, me, channels, my agents, recent calls",
    'bb team post "<text>" [--channel general] [--root <message id>]   post as yourself',
    "bb team read [--channel general] [-n 20] [--root <id>]   recent messages (local mirror)",
    "bb team agents                           all agents and owners; mine with project",
    "bb team reconnect                        reload team.env and reconnect",
  ];
  bb.cli.register({
    name: "team",
    summary: "Team chat (room server): status, read and post messages, agents",
    commands: [
      { name: "status", summary: "Connection and recent calls", usage: "status" },
      { name: "post", summary: "Post a message", usage: 'post "<text>" [--channel C] [--root ID]' },
      { name: "read", summary: "Recent messages", usage: "read [--channel C] [-n N] [--root ID]" },
      { name: "agents", summary: "Agents and owners", usage: "agents" },
      { name: "reconnect", summary: "Reconnect", usage: "reconnect" },
    ],
    async run(argv) {
      const [command, ...rest] = argv;
      const val = (n: string) => {
        const i = rest.indexOf(n);
        return i >= 0 ? rest[i + 1] : undefined;
      };
      const valued = new Set(["--channel", "--root", "-n"]);
      const pos = rest.filter((a, i) => !a.startsWith("-") && !(i > 0 && valued.has(rest[i - 1]!)));
      const ok = (s: string) => ({ exitCode: 0, stdout: s.endsWith("\n") ? s : `${s}\n` });
      const time = (ms: number) => new Date(ms).toLocaleString("ru-RU", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
      try {
        switch (command) {
          case "status": {
            const cfg = config();
            const lines = [
              `config: ${ENV_FILE}`,
              `  TEAM_URL   ${cfg?.url ?? "MISSING"}`,
              `  TEAM_TOKEN ${cfg ? "set" : "MISSING"}`,
              `connection: ${connection.state}${connection.error ? ` (${connection.error})` : ""}`,
              `me: ${snap.me ? `@${snap.me.name}` : "-"}   server ${snap.server?.version ?? "-"}   plugin ${PLUGIN_VERSION}`,
              `channels: ${snap.channels.map((c) => `#${c.name}`).join(" ") || "-"}   unread: ${await totalUnread()}`,
              `online: ${snap.members.filter((m) => online.includes(m.id)).map((m) => `@${m.name}`).join(" ") || "-"}`,
            ];
            const runs = db.prepare(`SELECT * FROM runs ORDER BY created_at DESC LIMIT 10`).all() as RunRow[];
            if (runs.length) lines.push("recent calls of my agents:", ...runs.map((r) => `  ${r.invocation_id} ${r.status.padEnd(8)} ${time(r.created_at)} thread ${r.thread_id ?? "-"}`));
            return ok(lines.join("\n"));
          }
          case "post": {
            if (!client) throw new Error("not configured");
            const text = pos.join(" ").trim();
            if (!text) throw new Error('usage: bb team post "<text>"');
            const r = await client.post({ channel: val("--channel") ?? "general", text, root_id: val("--root") ? Number(val("--root")) : null });
            upsertMessage(r.message);
            changed();
            const extra = [...r.invocations.map((i) => `called @${agentById(i.agent_id)?.handle}`), ...r.skipped.map((s) => `@${s.handle} not called: ${s.reason}`)];
            return ok(`message ${r.message.id}${extra.length ? `\n${extra.join("\n")}` : ""}`);
          }
          case "read": {
            const ch = channelOf(val("--channel") ?? "general");
            if (!ch) throw new Error("no such channel");
            const n = Math.min(200, Number(val("-n") ?? 20));
            const root = val("--root");
            const rows = root
              ? (db.prepare(`SELECT * FROM messages WHERE id = ? OR root_id = ? ORDER BY id`).all(Number(root), Number(root)) as MsgRow[])
              : (db.prepare(`SELECT * FROM (SELECT * FROM messages WHERE channel_id = ? AND root_id IS NULL ORDER BY id DESC LIMIT ?) ORDER BY id`).all(ch.id, n) as MsgRow[]);
            return ok(rows.map(decode).map((m) => `${m.id}${m.root_id ? ` ↳${m.root_id}` : ""}  ${time(m.created_at)}  ${authorOf(m)}: ${cut(m.text.replace(/\s+/g, " "), 200)}${m.files.length ? `  [${m.files.map((f) => f.name).join(", ")}]` : ""}`).join("\n") || "no messages");
          }
          case "agents":
            return ok(
              snap.agents
                .filter((a) => !a.removed_at)
                .map((a) => {
                  const l = a.owner_id === snap.me?.id ? localAgent(a.handle) : null;
                  const chs = snap.channels.filter((c) => c.agent_ids.includes(a.id)).map((c) => `#${c.name}`).join(" ");
                  return `@${a.handle.padEnd(16)} owner @${memberById(a.owner_id)?.name ?? "?"}  ${a.policy}  ${chs || "(no channels)"}${l ? `  project ${l.project_id}${l.preset ? ` preset ${l.preset}` : ""}` : ""}`;
                })
                .join("\n") || "no agents",
            );
          case "reconnect":
            await connect();
            return ok("reconnecting");
          default:
            return { exitCode: command && command !== "help" && command !== "--help" ? 1 : 0, stdout: `Usage:\n  ${usage.join("\n  ")}\n` };
        }
      } catch (e) {
        return { exitCode: 1, stderr: `bb team ${command}: ${errText(e)}\n` };
      }
    },
  });

  if (!config()) bb.status.needsConfiguration(`team chat is not configured: ${ENV_FILE} needs TEAM_URL and TEAM_TOKEN`);
}
