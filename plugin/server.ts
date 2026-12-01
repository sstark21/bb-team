// bb-plugin-team: this bb's seat in the team chat.
//
// - Keeps one outgoing WebSocket to the room server; after a drop it catches
//   up from the last applied event id (and reloads everything when the room's
//   database was restored). Messages are mirrored into the plugin's SQLite so
//   the «Команда» page opens instantly.
// - Runs @calls of this person's agents through lib/runs.ts: claim, bb thread
//   with the channel context, answer in the channel thread, recovery after
//   restarts and outages.
// - Safe mode: calls not from the owner run in a fresh worktree with
//   accept-edits, never in a thread the owner started; publishing as the
//   owner is refused inside team threads.
//
// Config: ~/.bb/plugins/team/team.env with TEAM_URL and TEAM_TOKEN (0600,
// filled through `bb secret request`, the same way as the hub plugin).
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { defineRpcContract, experimental_PluginRpcRefusal as Refusal, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import pkg from "./package.json";
import { authorName, mentionsMember, scrubSecrets, teamRules, type LocalAgentConfig, type RunMode } from "./lib/agent";
import { teamCli } from "./lib/cli";
import {
  agentSchema,
  channelSchema,
  invocationSchema,
  MAX_FILE_BYTES,
  memberRowSchema,
  memberSchema,
  messageSchema,
  RoomClient,
  RoomConnection,
  RoomHttpError,
  serverInfoSchema,
  type Channel,
  type ConnectionStatus,
  type Invocation,
  type Member,
  type MemberRow,
  type Message,
  type RoomEvent,
  type ServerInfo,
  type Agent,
} from "./lib/client";
import { Runs, type Preset, type RetryDecision, type ThreadsPort } from "./lib/runs";
import { findTurn, type TurnEvent } from "./lib/turns";

export const PLUGIN_VERSION: string = pkg.version;
export const TEAM_DIR = join(homedir(), ".bb", "plugins", "team");
export const ENV_FILE = process.env.TEAM_ENV_FILE || join(TEAM_DIR, "team.env");

// ------------------------------------------------------------------ page contract

const connectionSchema = z.object({ state: z.enum(["connecting", "online", "offline", "stopped"]), error: z.string().nullable(), since: z.number() });
const localAgentSchema = z.object({
  handle: z.string(),
  project_id: z.string(),
  preset: z.string().nullable(),
  provider_id: z.string().nullable(),
  model: z.string().nullable(),
  reasoning: z.string().nullable(),
  permission: z.enum(["accept-edits", "auto", "full"]).nullable(),
});
export const pageMessageSchema = messageSchema.extend({ author: z.string(), reply_count: z.number(), last_reply_at: z.number().nullable() });
export const pageInvocationSchema = invocationSchema
  .pick({ id: true, agent_id: true, owner_id: true, root_id: true, message_id: true, status: true, error: true, created_at: true, updated_at: true })
  .extend({ agent: z.string(), owner: z.string(), owner_online: z.boolean(), can_cancel: z.boolean() });
export const teamStateSchema = z.object({
  configured: z.boolean(),
  url: z.string().nullable(),
  connection: connectionSchema,
  me: memberSchema.nullable(),
  server: serverInfoSchema.nullable(),
  upgradeNeeded: z.boolean(),
  channels: z.array(channelSchema.extend({ unread: z.number() })),
  members: z.array(memberRowSchema),
  agents: z.array(agentSchema.extend({ owner: z.string(), mine: z.boolean(), local: localAgentSchema.nullable() })),
  channel: z.string(),
  messages: z.array(pageMessageSchema),
  invocations: z.array(pageInvocationSchema),
});
export type PageMessage = z.infer<typeof pageMessageSchema>;
export type PageInvocation = z.infer<typeof pageInvocationSchema>;
export type TeamState = z.infer<typeof teamStateSchema>;

const fileIn = z.object({ name: z.string().min(1).max(200), mime: z.string().max(100), dataBase64: z.string() });
const message = z.object({ message: z.string() });
export const rpcContract = defineRpcContract({
  state: { input: z.object({ channel: z.string().optional() }).strict(), output: teamStateSchema },
  unread: { input: z.object({}).strict(), output: z.object({ total: z.number() }) },
  thread: { input: z.object({ rootId: z.number().int() }).strict(), output: z.object({ messages: z.array(pageMessageSchema), invocations: z.array(pageInvocationSchema) }) },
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
    output: message,
  },
  removeAgent: { input: z.object({ handle: z.string() }).strict(), output: message },
  reconnect: { input: z.object({}).strict(), output: message },
  cancel: { input: z.object({ invocationId: z.string() }).strict(), output: message },
});

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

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
type PresetDef = Preset & { label: string };
function loadPresets(): Promise<Record<string, PresetDef>> {
  return new Promise((ok) =>
    execFile(cliPath, ["presets", "list", "--json"], { timeout: 30_000, maxBuffer: 4 * 1024 * 1024 }, (error, stdout) => {
      if (error) return ok({}); // the presets plugin is optional
      try {
        ok(JSON.parse(stdout) as Record<string, PresetDef>);
      } catch {
        ok({});
      }
    }),
  );
}

/** Expected refusals of page RPC calls (not handler errors). */
const refuse = (code: "conflict" | "forbidden" | "invalid" | "not_found", message: string) => new Refusal({ code, message });
const asRefusal = (e: unknown) => (e instanceof RoomHttpError && e.permanent ? refuse(e.status === 404 ? "not_found" : e.status === 403 ? "forbidden" : e.status === 409 ? "conflict" : "invalid", e.message) : e);

type MsgRow = Omit<Message, "mentions" | "files" | "final"> & { mentions: string; files: string };
type Snapshot = { me: Member | null; server: ServerInfo | null; channels: Channel[]; members: MemberRow[]; agents: Agent[] };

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
    `ALTER TABLE runs ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0`,
    `ALTER TABLE runs ADD COLUMN after_seq INTEGER NOT NULL DEFAULT 0`,
    `ALTER TABLE runs ADD COLUMN replying_at INTEGER`,
    `ALTER TABLE runs ADD COLUMN needs_owner INTEGER NOT NULL DEFAULT 0`,
    `CREATE TABLE seat (id TEXT NOT NULL)`,
    `INSERT INTO seat (id) VALUES (lower(hex(randomblob(12))))`,
    `ALTER TABLE runs ADD COLUMN note TEXT`,
  ]);
  /** This bb install's id in the room: which seat took a call. */
  const seat = (db.prepare(`SELECT id FROM seat LIMIT 1`).get() as { id: string }).id;

  // ---------------------------------------------------------------- state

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
  let lastLogPrune = 0;

  const log = (kind: string, text: string) => {
    db.prepare(`INSERT INTO log (at, kind, text) VALUES (?, ?, ?)`).run(Date.now(), kind, text.slice(0, 2000));
    if (Date.now() - lastLogPrune > 3600_000) {
      lastLogPrune = Date.now();
      db.prepare(`DELETE FROM log WHERE at < ?`).run(Date.now() - 14 * 86400_000);
    }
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

  const saveSnap = () => bb.storage.kv.set("snapshot", snap);
  const setCursor = async (id: number) => {
    cursor = id;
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

  const dir = () => ({ members: snap.members, agents: snap.agents });
  const agentById = (id: string) => snap.agents.find((a) => a.id === id) ?? null;
  const memberById = (id: string) => snap.members.find((m) => m.id === id) ?? null;
  const authorOf = (m: Pick<Message, "author_kind" | "author_id">) => authorName(m, dir());
  const channelById = (id: string) => snap.channels.find((c) => c.id === id) ?? null;
  const channelOf = (name: string) => snap.channels.find((c) => c.name === name.replace(/^#/, "")) ?? null;
  const localAgent = (handle: string) => (db.prepare(`SELECT * FROM local_agents WHERE handle = ?`).get(handle) as LocalAgentConfig | undefined) ?? null;
  const maxMessageId = (channelId: string) => (db.prepare(`SELECT MAX(id) id FROM messages WHERE channel_id = ?`).get(channelId) as { id: number | null }).id ?? 0;

  // ---------------------------------------------------------------- bb threads for the run lifecycle

  /** This call's turn in the thread's event log (lib/turns.ts), read page by page. */
  const turnOf = (threadId: string, invocationId: string, afterSeq: number) =>
    findTurn(
      async ({ afterSeq: after, limit, types }) =>
        (await bb.sdk.threads.events.list({ threadId, afterSeq: String(after), order: "asc", limit: String(limit), types: types as never })) as unknown as TurnEvent[],
      invocationId,
      afterSeq,
    );

  const retryDecisionSchema = z
    .object({
      requestId: z.string(),
      decision: z.union([z.object({ kind: z.literal("retry"), sendAt: z.number() }).passthrough(), z.object({ kind: z.literal("decline"), reason: z.string().optional() }).passthrough()]),
    })
    .passthrough()
    .nullable();

  const threads: ThreadsPort = {
    async spawn({ projectId, exec, input, title, metadata }) {
      type SpawnInput = NonNullable<Parameters<typeof bb.sdk.threads.spawn>[0]["input"]>;
      type Meta = NonNullable<Parameters<typeof bb.sdk.threads.spawn>[0]["pluginMetadata"]>;
      const t = await bb.sdk.threads.spawn({ projectId, ...exec, input: input as SpawnInput, title, pluginMetadata: metadata as Meta });
      return t.id;
    },
    async send(threadId, input) {
      // queue behind a running turn (the owner's, say); never steer it, or the answer would mix both
      await bb.sdk.threads.send({ threadId, mode: "queue-if-active", input: input as Parameters<typeof bb.sdk.threads.send>[0]["input"] });
    },
    async alive(threadId) {
      const [t] = await bb.sdk.threads.list({ threadIds: [threadId] });
      return !!t && !t.archivedAt && !t.deletedAt;
    },
    async status(threadId) {
      try {
        return (await bb.sdk.threads.get({ threadId })).status;
      } catch {
        return null;
      }
    },
    async lastSeq(threadId) {
      const [last] = (await bb.sdk.threads.events.list({ threadId, order: "desc", limit: "1" })) as unknown as { seq: number }[];
      return last?.seq ?? 0;
    },
    async turn(threadId, invocationId, afterSeq) {
      return turnOf(threadId, invocationId, afterSeq);
    },
    async pendingInteractions(threadId) {
      return (await bb.sdk.threads.interactions.list({ threadId })).length;
    },
    async queued(threadId) {
      return (await bb.sdk.threads.queue.list({ threadId })).length;
    },
    async retryDecision(threadId, requestId): Promise<RetryDecision | null> {
      // provider-retry owns failed turns; its decision says whether a retry is queued
      try {
        const d = await bb.sdk.plugins.callRpc({ pluginId: "provider-retry", method: "decision.get", input: { threadId }, outputSchema: retryDecisionSchema });
        if (!d || d.requestId !== requestId) return null;
        return d.decision.kind === "retry" ? { kind: "retry", sendAt: d.decision.sendAt } : { kind: "decline", reason: d.decision.reason ?? "provider-retry" };
      } catch {
        return null; // provider-retry is disabled or unreachable: the wait ends after a minute
      }
    },
    async stop(threadId) {
      await bb.sdk.threads.stop({ threadId });
    },
    async findSpawned(projectId, invocationId) {
      for (let offset = 0; ; offset += 200) {
        const list = await bb.sdk.threads.list({ projectId, originPluginId: bb.pluginId, limit: 200, offset, includeHidden: true });
        if (!list.length) return null;
        const meta = await bb.sdk.threads.experimental_listPluginMetadata({ threadIds: list.map((t) => t.id) });
        const hit = meta.threads.find((t) => (t.metadata as { team?: { invocation?: unknown } }).team?.invocation === invocationId);
        if (hit) return hit.threadId;
        if (list.length < 200) return null;
      }
    },
    async upload(projectId, bytes, name, mime) {
      return (await bb.sdk.projects.attachments.upload({ projectId, clientFile: bytes, filename: name, mimeType: mime })) as unknown as Record<string, unknown>;
    },
    async projectHost(projectId) {
      try {
        const p = await bb.sdk.projects.get({ projectId });
        const source = p.sources.find((s) => s.isDefault) ?? p.sources[0];
        return { exists: true, hostId: source?.hostId ?? null };
      } catch {
        return { exists: false, hostId: null };
      }
    },
  };

  const runs = new Runs({
    db,
    room: () => client,
    threads,
    me: () => snap.me,
    seat,
    directory: dir,
    channelName: (id) => channelById(id)?.name ?? id,
    agent: agentById,
    localAgent,
    preset: async (name) => (await loadPresets())[name] ?? null,
    saw: upsertMessage,
    sawInvocation: upsertInvocation,
    log,
    changed,
  });

  // Any of these may settle a call; each call is settled only by its own turn (see Runs.check).
  bb.events.on("thread.idle", ({ thread }) => runs.check(thread.id));
  bb.events.on("thread.failed", ({ thread }) => runs.check(thread.id));
  bb.events.on("interaction.pending", ({ thread }) => runs.check(thread.id));

  // ---------------------------------------------------------------- sync

  /** Full reload from REST: directory, the last messages of every channel, calls. */
  async function resync() {
    if (!client) return;
    const st = await client.state();
    snap = { me: st.me, server: st.server, channels: st.channels, members: st.members, agents: st.agents };
    online = st.members.filter((m) => m.online).map((m) => m.id);
    for (const ch of st.channels) {
      const { messages } = await client.messages(ch.name, { limit: 500, replies: true });
      messages.forEach(upsertMessage);
    }
    (await client.invocations()).invocations.forEach(upsertInvocation);
    await saveSnap();
    await setCursor(st.last_event_id);
    await bb.storage.kv.set("instance", st.server.instance ?? "");
    if (!(await bb.storage.kv.get("readInit"))) {
      for (const ch of st.channels) await bb.storage.kv.set(`read:${ch.id}`, maxMessageId(ch.id));
      await bb.storage.kv.set("readInit", true);
    }
    log("sync", `full reload, cursor ${cursor}`);
    changed();
  }

  async function applyEvent(e: RoomEvent) {
    if (e.id <= cursor) return;
    switch (e.type) {
      case "message.created":
        upsertMessage(e.payload.message);
        await maybePush(e.payload.message);
        break;
      case "invocation.updated":
        upsertInvocation(e.payload.invocation);
        if (snap.me && e.payload.invocation.owner_id === snap.me.id) {
          if (e.payload.invocation.status === "queued") void runs.take(e.payload.invocation);
          else void runs.closedInRoom(e.payload.invocation); // cancelled by the owner or the admin
        }
        break;
      case "agent.updated": {
        const a = e.payload.agent;
        snap.agents = [...snap.agents.filter((x) => x.id !== a.id), a].sort((x, y) => x.handle.localeCompare(y.handle));
        await saveSnap();
        break;
      }
      case "channel.updated": {
        const c = e.payload.channel;
        snap.channels = [...snap.channels.filter((x) => x.id !== c.id), c].sort((x, y) => x.name.localeCompare(y.name));
        await saveSnap();
        break;
      }
      case "member.updated": {
        const m = e.payload.member;
        const row: MemberRow = { id: m.id, name: m.name, revoked: !!m.revoked_at, online: online.includes(m.id) };
        snap.members = [...snap.members.filter((x) => x.id !== m.id), row].sort((x, y) => x.name.localeCompare(y.name));
        await saveSnap();
        break;
      }
    }
    await setCursor(e.id);
    changed();
  }

  /** Push to this person's devices when a fresh message names them. */
  async function maybePush(m: Message) {
    const me = snap.me;
    if (!me || (m.author_kind === "member" && m.author_id === me.id)) return;
    if (!mentionsMember(m, me.name) || Date.now() - m.created_at > 10 * 60_000) return;
    const ch = channelById(m.channel_id);
    try {
      await bb.sdk.plugins.callRpc({
        pluginId: "push-notifications",
        method: "notifications.send",
        input: { title: `${authorOf(m)} в #${ch?.name ?? "канале"}`.slice(0, 80), body: m.text.replace(/\s+/g, " ").slice(0, 180) },
        outputSchema: z.unknown(),
      });
    } catch (e) {
      bb.log.warn(`push failed: ${errText(e)}`);
    }
  }

  // ---------------------------------------------------------------- agent tool and instructions

  bb.agents.registerTool({
    name: "team_post",
    description: "Post a short intermediate note into the team chat thread this bb thread is answering (the final answer is posted automatically).",
    instructions: "team_post sends text to the team channel thread that called you. Use it only for short progress notes or questions to the people there.",
    presentation: { label: { pending: "Пишу в канал команды", completed: "Написал в канал команды" } },
    parameters: z.object({ text: z.string().min(1).max(8000) }),
    async execute({ text }, { threadId }) {
      const conv = runs.conversationOfThread(threadId);
      const run = runs.activeOn(threadId);
      const agent = conv ? agentById(conv.agent_id) : null;
      if (!conv || !run || !agent || !client) return { content: [{ type: "text", text: "This thread is not answering a team chat call right now." }], isError: true };
      const r = await client.post({ channel: conv.channel_id, root_id: conv.root_id, as_agent: agent.handle, invocation_id: run.invocation_id, text: scrubSecrets(text) });
      upsertMessage(r.message);
      changed();
      return `posted message ${r.message.id}`;
    },
  });

  bb.agents.configure((ctx) => {
    const team = (ctx.pluginMetadata as { team?: { agent?: unknown } }).team;
    if (!team || typeof team !== "object") return { tools: [], skills: ["team"] };
    // The mode comes from the plugin's own record, not from metadata the thread could edit.
    const conv = runs.conversationOfThread(ctx.thread.id);
    const mode: RunMode = conv?.mode === "owner" ? "owner" : "guest";
    const handle = conv ? (agentById(conv.agent_id)?.handle ?? "agent") : typeof team.agent === "string" && /^[a-z0-9_.-]+$/.test(team.agent) ? team.agent : "agent";
    return { tools: ["team_post"], skills: ["team"], instructions: teamRules(snap.me?.name ?? "хозяин", handle, mode) };
  });

  /** A thread started by this plugin, or a sub-thread of one. */
  async function insideTeamThread(threadId: string): Promise<boolean> {
    const ids = [threadId];
    try {
      const anc = await bb.sdk.threads.experimental_listAncestors({ threadIds: [threadId] });
      for (const t of anc.threads) ids.push(...t.ancestorIds);
    } catch {
      // fall through with the thread itself
    }
    if (ids.some((id) => runs.conversationOfThread(id))) return true;
    const meta = await bb.sdk.threads.experimental_listPluginMetadata({ threadIds: ids.slice(0, 200) });
    return meta.threads.some((t) => !!(t.metadata as { team?: unknown }).team);
  }

  /** Workspace paths of team threads (they do not move; cached per thread). */
  const workspaceOf = new Map<string, string | null>();
  async function insideTeamWorkspace(cwd: string): Promise<boolean> {
    // Only guest worktrees: an owner-mode thread works in the project's main checkout, where the owner's own threads post too.
    const threadsOfTeam = (db.prepare(`SELECT DISTINCT thread_id FROM conversations WHERE mode = 'guest'`).all() as { thread_id: string }[]).map((r) => r.thread_id);
    for (const id of threadsOfTeam) {
      if (!workspaceOf.has(id)) {
        try {
          const t = await bb.sdk.threads.get({ threadId: id });
          const env = t.environmentId ? await bb.sdk.environments.get({ environmentId: t.environmentId }) : null;
          workspaceOf.set(id, env?.path ?? null);
        } catch {
          workspaceOf.set(id, null);
        }
      }
      const ws = workspaceOf.get(id);
      if (ws && (cwd === ws || cwd.startsWith(ws.endsWith("/") ? ws : `${ws}/`))) return true;
    }
    return false;
  }

  // ---------------------------------------------------------------- connection

  async function connect() {
    conn?.stop();
    conn = null;
    const cfg = config();
    if (!cfg) {
      client = null;
      connection = { state: "offline", error: `нет ${ENV_FILE} с TEAM_URL и TEAM_TOKEN`, since: Date.now() };
      changed();
      return;
    }
    client = new RoomClient(cfg.url, cfg.token);
    snap = (await bb.storage.kv.get<Snapshot>("snapshot")) ?? snap;
    cursor = (await bb.storage.kv.get<number>("cursor")) ?? 0;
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
        for (const inv of items) await runs.take(inv);
      },
      onPresence: (ids) => {
        online = ids;
        snap.members = snap.members.map((m) => ({ ...m, online: ids.includes(m.id) }));
        changed();
      },
      onReady: async (info) => {
        snap.me = info.me;
        snap.server = info.server;
        await saveSnap();
        // A different database copy (restored from a backup) or a log behind our cursor: reload everything.
        const known = await bb.storage.kv.get<string>("instance");
        if ((info.server.instance && known && info.server.instance !== known) || cursor > info.last_event_id) {
          log("sync", `room database changed (instance ${known} → ${info.server.instance}, cursor ${cursor}, server ${info.last_event_id})`);
          await resync();
        } else if (info.server.instance && !known) await bb.storage.kv.set("instance", info.server.instance);
        log("connect", `online as ${info.me.name}, cursor ${cursor}, server last ${info.last_event_id}`);
        try {
          const st = await client!.state(); // presence and directory may have changed while we were away
          snap = { ...snap, channels: st.channels, members: st.members, agents: st.agents };
          online = st.members.filter((m) => m.online).map((m) => m.id);
          await saveSnap();
        } catch (e) {
          log("warn", `state after connect: ${errText(e)}`);
        }
        void runs.recover();
        changed();
      },
      onReset: async () => {
        await setCursor(0);
        await resync();
      },
      onStatus: (s) => {
        connection = s;
        changed();
      },
      log: (s) => bb.log.info(s),
    }).start();
  }

  bb.background.service("room", {
    async start(signal) {
      await connect();
      // Once a minute: missed idle events, undelivered replies; and if the socket stays down,
      // catch up and pick up queued calls over REST.
      const tick = async () => {
        if (!client) return;
        await runs.recover();
        if (conn?.status.state === "online") return;
        const { events } = await client.events(cursor, 500);
        for (const e of events) await applyEvent(e);
        for (const inv of (await client.pending()).invocations) await runs.take(inv);
      };
      await new Promise<void>((resolve) => {
        const timer = setInterval(() => void tick().catch((e) => bb.log.info(`tick: ${errText(e)}`)), 60_000);
        signal.addEventListener(
          "abort",
          () => {
            clearInterval(timer);
            conn?.stop();
            resolve();
          },
          { once: true },
        );
      });
    },
  });
  bb.onDispose(() => {
    if (publishTimer) clearTimeout(publishTimer);
    publishTimer = null;
    conn?.stop();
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
    // the owner may give up on a call of their own agent that is not finished
    can_cancel: i.owner_id === snap.me?.id && i.status !== "done" && i.status !== "failed",
  });
  const unread = async (ch: Channel) => {
    const read = (await bb.storage.kv.get<number>(`read:${ch.id}`)) ?? 0;
    const me = snap.me?.id ?? "";
    return (db.prepare(`SELECT COUNT(*) n FROM messages WHERE channel_id = ? AND id > ? AND NOT (author_kind = 'member' AND author_id = ?)`).get(ch.id, read, me) as { n: number }).n;
  };
  const needClient = () => {
    if (!client || !snap.me) throw refuse("invalid", "нет подключения к комнате: настройте team.env (bb team status)");
    return client;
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
          .map((r) => invocationSchema.parse(JSON.parse(r.json)))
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
    unread: async () => {
      let total = 0;
      for (const c of snap.channels) total += await unread(c);
      return { total };
    },
    thread: async ({ rootId }) => {
      if (client) {
        try {
          const r = await client.thread(rootId);
          r.messages.forEach(upsertMessage);
          r.invocations.forEach(upsertInvocation);
        } catch {
          // offline: show the local copy
        }
      }
      const msgs = (db.prepare(`SELECT * FROM messages WHERE id = ? OR root_id = ? ORDER BY id`).all(rootId, rootId) as MsgRow[]).map(decode).map((m) => pageMessage(m));
      const invs = (db.prepare(`SELECT json FROM invocations WHERE root_id = ? ORDER BY updated_at`).all(rootId) as { json: string }[]).map((r) => pageInvocation(invocationSchema.parse(JSON.parse(r.json))));
      return { messages: msgs, invocations: invs };
    },
    post: async ({ channel, text, rootId, files }) => {
      const c = needClient();
      try {
        const ids: string[] = [];
        for (const f of files ?? []) {
          const bytes = Buffer.from(f.dataBase64, "base64");
          if (bytes.length > MAX_FILE_BYTES) throw refuse("invalid", `${f.name}: больше 25 МБ`);
          ids.push((await c.upload(new Uint8Array(bytes), f.name, f.mime || "application/octet-stream")).file.id);
        }
        const r = await c.post({ channel: channel.replace(/^#/, ""), text, root_id: rootId ?? null, file_ids: ids });
        upsertMessage(r.message);
        r.invocations.forEach(upsertInvocation);
        await bb.storage.kv.set(`read:${r.message.channel_id}`, r.message.id);
        changed();
        return { messageId: r.message.id, skipped: r.skipped, invoked: r.invocations.map((i) => agentById(i.agent_id)?.handle ?? i.agent_id) };
      } catch (e) {
        throw asRefusal(e);
      }
    },
    markRead: async ({ channel }) => {
      const ch = channelOf(channel);
      if (ch) await bb.storage.kv.set(`read:${ch.id}`, maxMessageId(ch.id));
      changed();
      return { ok: true };
    },
    file: async ({ id }) => {
      const c = needClient();
      if (!/^f_[0-9a-f]+$/.test(id)) throw refuse("invalid", "bad file id");
      const row = db.prepare(`SELECT files FROM messages WHERE files LIKE ? LIMIT 1`).get(`%"${id}"%`) as { files: string } | undefined;
      const meta = row ? (JSON.parse(row.files) as Message["files"]).find((f) => f.id === id) : undefined;
      try {
        const bytes = await c.download(id);
        return { name: meta?.name ?? id, mime: meta?.mime ?? "application/octet-stream", dataBase64: Buffer.from(bytes).toString("base64") };
      } catch (e) {
        throw asRefusal(e);
      }
    },
    projects: async () => {
      const list = await bb.sdk.projects.list();
      const presets = await loadPresets();
      return { projects: list.map((p) => ({ id: p.id, name: p.name })), presets: Object.entries(presets).map(([name, p]) => ({ name, label: p.label })) };
    },
    saveAgent: async ({ handle, title, projectId, preset, policy, channels }) => {
      const c = needClient();
      handle = handle.trim().toLowerCase().replace(/^@/, "");
      const existing = snap.agents.find((a) => a.handle === handle && !a.removed_at);
      if (existing && existing.owner_id !== snap.me!.id) throw refuse("conflict", `@${handle} уже занят другим участником`);
      try {
        const a = existing ? (await c.updateAgent(handle, { title: title ?? existing.title, ...(policy ? { policy } : {}) })).agent : (await c.addAgent(handle, title ?? "")).agent;
        if (!existing && policy) await c.updateAgent(handle, { policy });
        db.prepare(
          `INSERT INTO local_agents (handle, project_id, preset, provider_id, model, reasoning, permission, created_at) VALUES (?, ?, ?, NULL, NULL, NULL, NULL, ?)
           ON CONFLICT(handle) DO UPDATE SET project_id = excluded.project_id, preset = excluded.preset`,
        ).run(a.handle, projectId, preset ?? null, Date.now());
        if (channels) {
          for (const ch of snap.channels) {
            const want = channels.includes(ch.name);
            if (want !== ch.agent_ids.includes(a.id)) await c.setChannelAgent(ch.name, a.handle, want);
          }
        }
        changed();
        return { message: `@${a.handle} сохранён` };
      } catch (e) {
        throw asRefusal(e);
      }
    },
    removeAgent: async ({ handle }) => {
      const c = needClient();
      try {
        await c.removeAgent(handle);
      } catch (e) {
        throw asRefusal(e);
      }
      db.prepare(`DELETE FROM local_agents WHERE handle = ?`).run(handle);
      changed();
      return { message: `@${handle} удалён` };
    },
    cancel: async ({ invocationId }) => {
      const c = needClient();
      try {
        await c.cancel(invocationId);
      } catch (e) {
        throw asRefusal(e);
      }
      return { message: "вызов отменён" };
    },
    reconnect: async () => {
      await connect();
      return { message: "переподключаюсь" };
    },
  });

  // ---------------------------------------------------------------- CLI

  bb.cli.register(
    teamCli({
      envFile: ENV_FILE,
      pluginVersion: PLUGIN_VERSION,
      configured: () => config(),
      connection: () => connection,
      me: () => snap.me,
      server: () => snap.server,
      channels: () => snap.channels.map((c) => ({ name: c.name, unread: 0 })),
      online: () => snap.members.filter((m) => online.includes(m.id)).map((m) => m.name),
      agentsText: () =>
        snap.agents
          .filter((a) => !a.removed_at)
          .map((a) => {
            const l = a.owner_id === snap.me?.id ? localAgent(a.handle) : null;
            const chs = snap.channels.filter((c) => c.agent_ids.includes(a.id)).map((c) => `#${c.name}`).join(" ");
            return `@${a.handle.padEnd(16)} owner @${memberById(a.owner_id)?.name ?? "?"}  ${a.policy}  ${chs || "(no channels)"}${l ? `  project ${l.project_id}${l.preset ? ` preset ${l.preset}` : ""}` : ""}`;
          })
          .join("\n"),
      recentRuns: () => runs.recent(10),
      read: (channel, limit, root) => {
        if (root) return (db.prepare(`SELECT * FROM messages WHERE id = ? OR root_id = ? ORDER BY id`).all(root, root) as MsgRow[]).map(decode);
        const ch = channelOf(channel);
        if (!ch) return [];
        return (db.prepare(`SELECT * FROM (SELECT * FROM messages WHERE channel_id = ? AND root_id IS NULL ORDER BY id DESC LIMIT ?) ORDER BY id`).all(ch.id, limit) as MsgRow[]).map(decode);
      },
      author: authorOf,
      agentHandle: (id) => agentById(id)?.handle ?? id,
      post: async (channel, text, root) => {
        if (!client) throw new Error("not configured: see bb team status");
        const r = await client.post({ channel, text, root_id: root });
        upsertMessage(r.message);
        changed();
        return r;
      },
      insideTeamThread,
      insideTeamWorkspace,
      cancel: async (id) => {
        if (!client) throw new Error("not configured: see bb team status");
        return (await client.cancel(id)).invocation;
      },
      reconnect: connect,
    }),
  );

  if (!config()) bb.status.needsConfiguration(`team chat is not configured: ${ENV_FILE} needs TEAM_URL and TEAM_TOKEN`);
}
