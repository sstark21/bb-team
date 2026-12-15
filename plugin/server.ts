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
import { readFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { defineRpcContract, experimental_PluginRpcRefusal as Refusal, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { fileURLToPath } from "node:url";
import pkg from "./package.json";
import { authorName, extraProjects, repoOfKey, mentionsMember, runMode, scrubSecrets, teamRules, type LocalAgentConfig, type RunMode } from "./lib/agent";
import { teamCli } from "./lib/cli";
import { guestCopies } from "./lib/guest";
import { MIGRATIONS, reloadMirror, upsertInvocation as mirrorInvocation, upsertMessage as mirrorMessage, upsertTask as mirrorTask, upsertCall as mirrorCall } from "./lib/mirror";
import { callTaskText, transcribe, transcriptPost } from "./lib/calls";
import {
  agentSchema,
  callSchema,
  type Call,
  channelSchema,
  invocationSchema,
  MAX_FILE_BYTES,
  guessMime,
  memberRowSchema,
  memberSchema,
  messageSchema,
  RoomClient,
  RoomConnection,
  pullEvents,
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
  EMPTY_INTEGRATIONS,
  integrationsSchema,
  type Integrations,
  taskSchema,
  TASK_ACTIONS,
  type Task,
} from "./lib/client";
import { findRefs, MAX_REFS_PER_MESSAGE } from "./lib/refs";
import { Runs, type Preset, type RetryDecision, type ThreadsPort } from "./lib/runs";
import { findTurn, type TurnEvent } from "./lib/turns";
import { issueDraft, issueReply } from "./lib/issue";
import { compareUrl, defaultPrTitle, GH_BINS, ghPrCreate, ghReady, githubRepo, prBody, prBranch, prPostText } from "./lib/pr";
import { git as gitIn } from "./lib/guest";
import { linkData, pageCard, Unfurler, type GithubAuth, type PageCard } from "./lib/unfurl";
import { UPDATE_ACTIONS, Updater, updateViewSchema } from "./lib/update";
import { bbUpdatePorts } from "./lib/update-bb";

export const PLUGIN_VERSION: string = pkg.version;
export const TEAM_DIR = join(homedir(), ".bb", "plugins", "team");
export const ENV_FILE = process.env.TEAM_ENV_FILE || join(TEAM_DIR, "team.env");
/** Archive installs of the plugin: the unpacked server archive and the releases the self-update installs. */
export const MANAGED_DIR = join(homedir(), ".bb", "team-plugin");

/** guard/guard.cjs of this plugin, next to server.ts or one level above dist/server.js. */
function guardSource(): string {
  for (const rel of ["./guard/guard.cjs", "../guard/guard.cjs"]) {
    const file = fileURLToPath(new URL(rel, import.meta.url));
    if (existsSync(file)) return readFileSync(file, "utf8");
  }
  throw new Error("guard/guard.cjs не найден в плагине");
}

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
  extra_project_ids: z.array(z.string()),
});
/** Keys of the GitHub and Linear refs in the text (cards come separately, keyed the same way). */
export const pageAccessSchema = z.object({
  agent: z.string(),
  state: z.enum(["closed", "request"]),
  requester: z.string(),
  requester_is_me: z.boolean(),
  owner: z.string(),
  owner_is_me: z.boolean(),
  /** The agent answers everyone now (the owner opened it, or it was never closed). */
  open: z.boolean(),
});
export const pageMessageSchema = messageSchema.extend({ author: z.string(), reply_count: z.number(), last_reply_at: z.number().nullable(), refs: z.array(z.string()), access: pageAccessSchema.nullable().optional() });
export const pageCardSchema = z.object({
  key: z.string(),
  kind: z.enum(["pr", "issue", "commit", "linear"]),
  status: z.enum(["ok", "no_access", "error", "unconfigured"]),
  error: z.string().nullable(),
  url: z.string().nullable(),
  label: z.string(),
  title: z.string().nullable(),
  state: z.string().nullable(),
  tone: z.enum(["open", "progress", "done", "merged", "closed", "draft", "neutral"]).nullable(),
  author: z.string().nullable(),
  assignee: z.string().nullable(),
  ci: z.enum(["success", "failure", "pending"]).nullable(),
  ci_failed: z.array(z.string()),
  private: z.boolean(),
  repo: z.string().nullable(),
  team: z.string().nullable(),
  project: z.string().nullable(),
  labels: z.array(z.string()),
  branch: z.string().nullable(),
  priority: z.string().nullable(),
  fetched_at: z.number(),
}) satisfies z.ZodType<PageCard>;
const cardsSchema = z.record(z.string(), pageCardSchema);
export const pageInvocationSchema = invocationSchema
  .pick({ id: true, agent_id: true, owner_id: true, root_id: true, message_id: true, status: true, error: true, created_at: true, updated_at: true })
  .extend({ guest: z.boolean(), agent: z.string(), owner: z.string(), owner_online: z.boolean(), can_cancel: z.boolean(), can_pr: z.boolean() });
export const pageTaskSchema = z.object({
  root_id: z.number(),
  status: taskSchema.shape.status,
  assignee: z.string(),
  mine: z.boolean(),
  agent: z.string().nullable(),
});
/** A call as the page shows it: member ids resolved to names. */
export const pageCallSchema = callSchema.pick({ root_id: true, provider: true, url: true, started_at: true, ended_at: true }).extend({ active: z.array(z.string()), participants: z.array(z.string()) });
export type PageCall = z.infer<typeof pageCallSchema>;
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
  cards: cardsSchema,
  tasks: z.array(pageTaskSchema),
  calls: z.array(pageCallSchema),
  /** Whether this person can turn a message into a Linear issue (has LINEAR_API_KEY). */
  linear: z.boolean(),
  /** Self-update: the version the room serves, the button, the last result. */
  update: updateViewSchema,
});
export type PageCardData = z.infer<typeof pageCardSchema>;
export type PageTask = z.infer<typeof pageTaskSchema>;
export type PageMessage = z.infer<typeof pageMessageSchema>;
export type PageInvocation = z.infer<typeof pageInvocationSchema>;
export type TeamState = z.infer<typeof teamStateSchema>;

const fileIn = z.object({ name: z.string().min(1).max(200), mime: z.string().max(100), dataBase64: z.string() });
const message = z.object({ message: z.string() });
export const rpcContract = defineRpcContract({
  state: { input: z.object({ channel: z.string().optional() }).strict(), output: teamStateSchema },
  unread: { input: z.object({}).strict(), output: z.object({ total: z.number() }) },
  thread: { input: z.object({ rootId: z.number().int() }).strict(), output: z.object({ messages: z.array(pageMessageSchema), invocations: z.array(pageInvocationSchema), cards: cardsSchema, task: pageTaskSchema.nullable(), call: pageCallSchema.nullable() }) },
  callStart: { input: z.object({ channel: z.string() }).strict(), output: z.object({ ok: z.boolean() }) },
  callJoin: { input: z.object({ rootId: z.number().int() }).strict(), output: z.object({ url: z.string() }) },
  callEnd: { input: z.object({ rootId: z.number().int() }).strict(), output: z.object({ ok: z.boolean() }) },
  callTranscribe: { input: z.object({ rootId: z.number().int(), name: z.string().max(300), mime: z.string().max(200), dataBase64: z.string() }).strict(), output: z.object({ ok: z.boolean() }) },
  callTasks: { input: z.object({ rootId: z.number().int(), titles: z.array(z.string().trim().min(1).max(2000)).min(1).max(20) }).strict(), output: z.object({ created: z.number(), left: z.array(z.string()), error: z.string().nullable() }) },
  setTask: { input: z.object({ messageId: z.number().int(), action: z.enum(TASK_ACTIONS) }).strict(), output: z.object({ ok: z.boolean() }) },
  assignAgent: { input: z.object({ messageId: z.number().int(), handle: z.string() }).strict(), output: z.object({ message: z.string() }) },
  issueDraft: {
    input: z.object({ messageId: z.number().int() }).strict(),
    output: z.object({ teams: z.array(z.object({ id: z.string(), key: z.string(), name: z.string() })), teamId: z.string().nullable(), title: z.string(), description: z.string() }),
  },
  createIssue: {
    input: z.object({ messageId: z.number().int(), teamId: z.string().min(1).max(100), title: z.string().trim().min(1).max(255), description: z.string().max(20_000) }).strict(),
    output: z.object({ identifier: z.string(), url: z.string(), replyId: z.number().nullable() }),
  },
  post: {
    input: z.object({ channel: z.string(), text: z.string().max(20_000), rootId: z.number().int().nullable().optional(), files: z.array(fileIn).max(10).optional() }).strict(),
    output: z.object({ messageId: z.number(), skipped: z.array(z.object({ handle: z.string(), reason: z.string(), code: z.enum(["closed"]).optional() })), invoked: z.array(z.string()), retryable: z.boolean().optional(), error: z.string().optional() }),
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
        extraProjectIds: z.array(z.string()).max(10).optional(),
        channels: z.array(z.string()).optional(),
      })
      .strict(),
    output: message,
  },
  removeAgent: { input: z.object({ handle: z.string() }).strict(), output: message },
  reconnect: { input: z.object({}).strict(), output: message },
  cancel: { input: z.object({ invocationId: z.string() }).strict(), output: message },
  /** The owner looks at the patch a guest call left in the copy. */
  prPreview: {
    input: z.object({ invocationId: z.string() }).strict(),
    output: z.object({ agent: z.string(), repo: z.string(), base: z.string(), title: z.string(), stat: z.string(), patch: z.string(), truncated: z.boolean(), blocked: z.array(z.string()), binary: z.array(z.string()), hash: z.string() }),
  },
  /** The owner confirms the patch they saw (by its hash): branch, commit, push, PR. */
  prCreate: {
    input: z.object({ invocationId: z.string(), hash: z.string().min(40).max(64), title: z.string().trim().min(1).max(200) }).strict(),
    output: z.object({ url: z.string() }),
  },
  /** A colleague asks the owner of a closed agent to open it. */
  requestAccess: { input: z.object({ handle: z.string(), messageId: z.number().int() }).strict(), output: message },
  /** The owner opens their agent for the team (from the access request in the channel). */
  openAgent: { input: z.object({ handle: z.string() }).strict(), output: message },
  update: { input: z.object({ action: z.enum(UPDATE_ACTIONS) }).strict(), output: z.object({ message: z.string(), update: updateViewSchema }) },
});

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const TASK_LABEL = { taken: "[взято]", in_progress: "[в работе]", done: "[готово]" } as const;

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
    execFile(cliPath, ["presets", "list", "--json"], { timeout: 8_000, maxBuffer: 4 * 1024 * 1024 }, (error, stdout) => {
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
/** Events fetched per request while catching up. */
const CATCH_UP_PAGE = 500;
const refuse = (code: "conflict" | "forbidden" | "invalid" | "not_found", message: string) => new Refusal({ code, message });
const asRefusal = (e: unknown) => (e instanceof RoomHttpError && e.permanent ? refuse(e.status === 404 ? "not_found" : e.status === 403 ? "forbidden" : e.status === 409 ? "conflict" : "invalid", e.message) : e);

type MsgRow = Omit<Message, "mentions" | "files" | "final" | "meta"> & { mentions: string; files: string; meta: string | null };
type Snapshot = { me: Member | null; server: ServerInfo | null; channels: Channel[]; members: MemberRow[]; agents: Agent[]; integrations?: Integrations };

export default function teamPlugin(bb: BbPluginApi) {
  const db = bb.storage.database();
  bb.storage.migrate(db, MIGRATIONS);
  /** This bb install's id in the room: which seat took a call. */
  const seat = (db.prepare(`SELECT id FROM seat LIMIT 1`).get() as { id: string }).id;

  // ---------------------------------------------------------------- state

  const config = () => {
    const env = readEnvFile(ENV_FILE);
    return env.TEAM_URL && env.TEAM_TOKEN ? { url: env.TEAM_URL.replace(/\/+$/, ""), token: env.TEAM_TOKEN } : null;
  };
  /** Personal GitHub and Linear credentials (optional) live in the same team.env. */
  const integrationEnv = () => {
    const env = readEnvFile(ENV_FILE);
    return { github: env.GITHUB_TOKEN?.trim() || null, linear: env.LINEAR_API_KEY?.trim() || null };
  };
  let client: RoomClient | null = null;
  let conn: RoomConnection | null = null;
  let connection: ConnectionStatus = { state: "offline", error: "not started", since: Date.now() };
  let online: string[] = [];
  let snap: Snapshot = { me: null, server: null, channels: [], members: [], agents: [] };
  let cursor = 0;
  let lastPublish = 0;
  let publishTimer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;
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
    // a replaced generation (after a self-update) has no realtime channel any more
    if (publishTimer || disposed) return;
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

  const decode = (r: MsgRow): Message => ({ ...r, mentions: JSON.parse(r.mentions), files: JSON.parse(r.files), meta: r.meta ? JSON.parse(r.meta) : null });
  const upsertMessage = (m: Message) => mirrorMessage(db, m);
  const upsertInvocation = (i: Invocation) => mirrorInvocation(db, i);
  const upsertTask = (t: Task) => mirrorTask(db, t);
  const dropTask = (rootId: number) => db.prepare(`DELETE FROM tasks WHERE root_id = ?`).run(rootId);
  const taskOf = (rootId: number): Task | null => {
    const row = db.prepare(`SELECT json FROM tasks WHERE root_id = ?`).get(rootId) as { json: string } | undefined;
    return row ? taskSchema.parse(JSON.parse(row.json)) : null;
  };

  const upsertCall = (c: Call) => mirrorCall(db, c);
  const callOf = (rootId: number): Call | null => {
    const row = db.prepare(`SELECT json FROM calls WHERE root_id = ?`).get(rootId) as { json: string } | undefined;
    return row ? callSchema.parse(JSON.parse(row.json)) : null;
  };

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
    async provider(threadId) {
      try {
        return ((await bb.sdk.threads.get({ threadId })) as { providerId?: string }).providerId ?? null;
      } catch {
        return null;
      }
    },
    async send(threadId, input, permissionMode) {
      // queue behind a running turn (the owner's, say); never steer it, or the answer would mix both
      await bb.sdk.threads.send({ threadId, mode: "queue-if-active", input: input as Parameters<typeof bb.sdk.threads.send>[0]["input"], ...(permissionMode ? { permissionMode } : {}) });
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
        const path = source && "path" in source && typeof source.path === "string" && existsSync(source.path) ? source.path : null;
        return { exists: true, hostId: source?.hostId ?? null, path, name: p.name };
      } catch {
        return { exists: false, hostId: null, path: null };
      }
    },
  };

  // ---------------------------------------------------------------- GitHub and Linear cards

  /** GITHUB_TOKEN from team.env, else the token of the gh CLI (cached 10 min), else anonymous. */
  let ghCache: { auth: GithubAuth; at: number } | null = null;
  const ghToken = (): Promise<string | null> =>
    new Promise((ok) => {
      const tryAt = (bins: string[]) => {
        const [bin, ...rest] = bins;
        if (!bin) return ok(null);
        execFile(bin, ["auth", "token"], { timeout: 5000 }, (error, stdout) => (error ? tryAt(rest) : ok(stdout.trim() || null)));
      };
      tryAt(GH_BINS);
    });
  async function githubAuth(): Promise<GithubAuth> {
    const fromEnv = integrationEnv().github;
    if (fromEnv) return { token: fromEnv, source: "team.env" };
    if (ghCache && Date.now() - ghCache.at < 10 * 60_000) return ghCache.auth;
    const token = await ghToken();
    ghCache = { auth: token ? { token, source: "gh" } : { token: null, source: "none" }, at: Date.now() };
    return ghCache.auth;
  }
  const unfurler = new Unfurler({ db, github: githubAuth, linearKey: () => integrationEnv().linear, log });
  unfurler.prune();
  const integrations = () => snap.integrations ?? EMPTY_INTEGRATIONS;
  /** Team keys a bare FE-123 may use: this person's Linear teams and the room's routed and shared ones. */
  const linearKeys = () =>
    new Set([
      ...unfurler.linearTeamKeysCached(),
      ...integrations().linear_routes.filter((r) => r.kind === "team").map((r) => r.key),
      ...integrations().shared.filter((x) => x.kind === "linear").map((x) => x.key),
    ]);
  /** Integration messages carry their own text; their links are not unfurled again. */
  const refsOf = (m: Message, keys = linearKeys()) => (m.author_kind === "app" ? [] : findRefs(m.text, keys));
  /** Cards known for these messages; stale or missing ones are read in the background and the page is told. */
  function cardsFor(messages: Message[]): Record<string, PageCard> {
    const keys = linearKeys();
    const refs = messages.flatMap((m) => refsOf(m, keys).map((r) => r.key));
    if (!refs.length) return {};
    unfurler.refresh(refs, changed);
    return Object.fromEntries([...unfurler.cached(refs)].map(([k, c]) => [k, pageCard(c)]));
  }

  const guests = guestCopies(join(TEAM_DIR, "guests"), guardSource);
  const runs = new Runs({
    links: async (messages, mode) => {
      const keys = linearKeys();
      const seen = new Set<string>();
      const refs = messages.flatMap((m) => refsOf(m, keys)).filter((r) => !seen.has(r.key) && !!seen.add(r.key)).slice(-2 * MAX_REFS_PER_MESSAGE);
      if (!refs.length) return [];
      const cards = await unfurler.resolve(refs);
      return cards.map((c) => linkData(c, { guest: mode === "guest", integrations: integrations() }));
    },
    db,
    room: () => client,
    threads,
    guests,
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

  // ---------------------------------------------------------------- self-update

  /** Posts from the page or the CLI in flight: a self-update waits for them. */
  let sending = 0;
  const whileSending = async <T>(fn: () => Promise<T>): Promise<T> => {
    sending++;
    try {
      return await fn();
    } finally {
      sending--;
    }
  };
  const updater = new Updater({
    ...bbUpdatePorts(bb),
    installed: PLUGIN_VERSION,
    packageName: pkg.name,
    managedRoot: MANAGED_DIR,
    home: homedir(),
    kv: bb.storage.kv,
    recommended: () => snap.server?.pluginVersion,
    download: () => {
      if (!client) throw new Error("нет подключения к комнате");
      return client.pluginArchive();
    },
    busy: () => (sending ? "sending" : runs.busy()),
    changed,
    log,
  });
  void updater.start().catch((e) => log("update", `start: ${errText(e)}`));
  bb.onDispose(() => updater.stop());

  // Any of these may settle a call; each call is settled only by its own turn (see Runs.check).
  bb.events.on("thread.idle", ({ thread }) => runs.check(thread.id));
  bb.events.on("thread.failed", ({ thread }) => runs.check(thread.id));
  bb.events.on("interaction.pending", ({ thread }) => runs.check(thread.id));

  // ---------------------------------------------------------------- sync

  /**
   * Apply what the room has beyond our cursor (a message whose reply was lost may be there already).
   * Runs in the socket's own queue, so it never overlaps the events that arrive live; applyEvent
   * skips ids at or below the cursor, so nothing is applied or pushed twice.
   */
  async function catchUp() {
    if (!client) return;
    const pull = () => pullEvents(client!, () => cursor, applyEvent, CATCH_UP_PAGE);
    await (conn ? conn.run(pull) : pull());
  }

  /**
   * A post failed for a reason that may pass (timeout, network, 429, 5xx): the room may have
   * stored the message although the reply was lost. Catch up so it shows, and say so.
   */
  async function recoverLostPost(e: unknown) {
    log("warn", `post failed (${errText(e)}); the message may or may not have arrived`);
    const before = cursor;
    let landed = false;
    try {
      await catchUp();
      landed = cursor > before;
    } catch {
      /* still offline */
    }
    const hint = landed ? "Лента обновлена: проверьте, не дошло ли сообщение, прежде чем повторять." : "Текст сохранён в поле.";
    return { messageId: 0, retryable: true, error: `Не отправлено: ${errText(e)}. ${hint}` };
  }

  /** Full reload from REST: directory, the last messages of every channel, calls. */
  async function resync() {
    if (!client) return;
    const { state: st, wiped } = await reloadMirror(db, client, await bb.storage.kv.get<string>("mirror"));
    if (wiped) log("sync", `mirror cleared: it held another room database copy`);
    snap = { me: st.me, server: st.server, channels: st.channels, members: st.members, agents: st.agents, integrations: st.integrations ?? EMPTY_INTEGRATIONS };
    online = st.members.filter((m) => m.online).map((m) => m.id);
    await saveSnap();
    await setCursor(st.last_event_id);
    await bb.storage.kv.set("instance", st.server.instance ?? "");
    await bb.storage.kv.set("mirror", st.server.instance ?? "");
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
      case "message.created": {
        const m = e.payload.message;
        upsertMessage(m);
        // a Linear event about FE-12: the card of FE-12 is read again next time it is shown
        if (m.author_kind === "app" && m.meta?.linear) unfurler.invalidate(`lin:${m.meta.linear.identifier}`);
        await maybePush(m);
        break;
      }
      case "task.updated":
        if (e.payload.task) upsertTask(e.payload.task);
        else dropTask(e.payload.root_id);
        break;
      case "call.updated":
        upsertCall(e.payload.call);
        break;
      case "integrations.updated":
        snap.integrations = integrationsSchema.parse(e.payload.integrations);
        await saveSnap();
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
      if (conv.mode === "guest" && !guests.armed(conv.key)) return { content: [{ type: "text", text: "The guest guard is not active in this thread: nothing is posted." }], isError: true };
      const r = await client.post({ channel: conv.channel_id, root_id: conv.root_id, as_agent: agent.handle, invocation_id: run.invocation_id, text: scrubSecrets(text) });
      upsertMessage(r.message);
      changed();
      return `posted message ${r.message.id}`;
    },
  });

  bb.agents.registerTool({
    name: "team_find",
    description: "Search the repository copy of a team chat guest call: lines matching `pattern` (extended regex), or the file list when `pattern` is omitted.",
    instructions: "In a guest call there is no shell: use team_find to list and search files, then Read them.",
    presentation: { label: { pending: "Ищу в копии репозитория", completed: "Поискал в копии репозитория" } },
    parameters: z.object({ pattern: z.string().max(500).optional(), path: z.string().max(500).optional().describe("folder, file or glob inside the repository") }),
    async execute({ pattern, path }, { threadId }) {
      const conv = runs.conversationOfThread(threadId);
      if (conv?.mode !== "guest") return { content: [{ type: "text", text: "team_find works only in a guest call of the team chat." }], isError: true };
      try {
        return await guests.find(conv.key, pattern, path);
      } catch (e) {
        return { content: [{ type: "text", text: `search failed: ${e instanceof Error ? e.message.slice(0, 500) : String(e)}` }], isError: true };
      }
    },
  });

  bb.agents.configure((ctx) => {
    const team = (ctx.pluginMetadata as { team?: { agent?: unknown } }).team;
    if (!team || typeof team !== "object") return { tools: [], skills: ["team"] };
    // The mode comes from the plugin's own record, not from metadata the thread could edit.
    const conv = runs.conversationOfThread(ctx.thread.id);
    const mode: RunMode = conv?.mode === "owner" ? "owner" : "guest";
    const handle = conv ? (agentById(conv.agent_id)?.handle ?? "agent") : typeof team.agent === "string" && /^[a-z0-9_.-]+$/.test(team.agent) ? team.agent : "agent";
    return { tools: mode === "guest" ? ["team_post", "team_find"] : ["team_post"], skills: ["team"], instructions: teamRules(snap.me?.name ?? "хозяин", handle, mode) };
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
    ghCache = null; // team.env may have new credentials
    unfurler.invalidateFailures();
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
        // Before 0.6.1 a reload kept the old copy's messages; "mirror" says which copy the local tables hold.
        const mirrored = await bb.storage.kv.get<string>("mirror");
        if ((info.server.instance && ((known && info.server.instance !== known) || mirrored !== info.server.instance)) || cursor > info.last_event_id) {
          log("sync", `room database changed (instance ${known} → ${info.server.instance}, mirror ${mirrored ?? "-"}, cursor ${cursor}, server ${info.last_event_id})`);
          await resync();
        } else if (info.server.instance && !known) await bb.storage.kv.set("instance", info.server.instance);
        log("connect", `online as ${info.me.name}, cursor ${cursor}, server last ${info.last_event_id}`);
        try {
          const st = await client!.state(); // presence and directory may have changed while we were away
          snap = { ...snap, channels: st.channels, members: st.members, agents: st.agents, integrations: st.integrations ?? EMPTY_INTEGRATIONS };
          online = st.members.filter((m) => m.online).map((m) => m.id);
          // tasks may have changed while an older plugin of this bb skipped their events
          st.tasks?.forEach(upsertTask);
          st.calls?.forEach(upsertCall);
          await saveSnap();
        } catch (e) {
          log("warn", `state after connect: ${errText(e)}`);
        }
        void runs.recover();
        void unfurler.linearTeams().then(changed); // team keys for bare FE-123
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
        await catchUp();
        for (const inv of (await client.pending()).invocations) await runs.take(inv);
      };
      await new Promise<void>((resolve) => {
        const timer = setInterval(() => void tick().catch((e) => bb.log.info(`tick: ${errText(e)}`)), 60_000);
        // the first automatic update at least a minute after start: calls recovered by then count as busy
        const updates = setInterval(() => void updater.tick().catch((e) => bb.log.info(`update: ${errText(e)}`)), 60_000);
        signal.addEventListener(
          "abort",
          () => {
            clearInterval(timer);
            clearInterval(updates);
            conn?.stop();
            resolve();
          },
          { once: true },
        );
      });
    },
  });
  bb.onDispose(() => {
    disposed = true;
    if (publishTimer) clearTimeout(publishTimer);
    publishTimer = null;
    conn?.stop();
  });

  // ---------------------------------------------------------------- page RPC

  /** An access notice of the room («агент закрыт», «просит открыть»): who is who, and whether the agent is open now. */
  const pageAccess = (m: Message): PageMessage["access"] => {
    const a = m.author_kind === "app" && m.author_id === "team" ? m.meta?.access : undefined;
    if (!a) return null;
    const agent = snap.agents.find((x) => x.handle === a.agent && !x.removed_at);
    if (!agent) return null;
    return {
      agent: a.agent,
      state: a.state,
      requester: memberById(a.requester_id)?.name ?? "?",
      requester_is_me: a.requester_id === snap.me?.id,
      owner: memberById(agent.owner_id)?.name ?? "?",
      owner_is_me: agent.owner_id === snap.me?.id,
      open: agent.policy === "all",
    };
  };
  const pageMessage = (m: Message, replies?: { n: number; last: number | null }, keys = linearKeys()): PageMessage => ({
    ...m,
    author: authorOf(m),
    reply_count: replies?.n ?? 0,
    last_reply_at: replies?.last ?? null,
    refs: refsOf(m, keys).map((r) => r.key),
    access: pageAccess(m),
  });
  /** The guest copy of a finished call, if the call is this bb's and the copy is still there. */
  const prCopyKey = (invocationId: string): string | null => {
    const r = runs.run(invocationId);
    if (!r || r.status !== "done" || r.outcome !== "done" || !guests.ready(r.conv_key)) return null;
    // only the newest call of the conversation holds the patch that is in the copy now, and not while another runs
    if (runs.openIn(r.conv_key) || runs.latestIn(r.conv_key)?.invocation_id !== invocationId || runs.prUrl(invocationId)) return null;
    return r.conv_key;
  };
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
    guest: runMode(i) === "guest",
    agent: agentById(i.agent_id)?.handle ?? "?",
    owner: memberById(i.owner_id)?.name ?? "?",
    owner_online: online.includes(i.owner_id),
    // the owner may give up on a call of their own agent that is not finished
    can_cancel: i.owner_id === snap.me?.id && i.status !== "done" && i.status !== "failed",
    // a finished guest call of this person's agent whose copy is still here: «Сделать PR»
    can_pr: i.owner_id === snap.me?.id && i.status === "done" && runMode(i) === "guest" && prCopyKey(i.id) !== null,
  });
  const pageTask = (t: Task) => ({
    root_id: t.root_id,
    status: t.status,
    assignee: memberById(t.assignee_id)?.name ?? "?",
    mine: t.assignee_id === snap.me?.id,
    agent: t.agent_id ? (agentById(t.agent_id)?.handle ?? null) : null,
  });
  const pageCall = (c: Call): PageCall => {
    const names = (ids: string[]) => ids.map((id) => memberById(id)?.name ?? "?");
    return { root_id: c.root_id, provider: c.provider, url: c.url, started_at: c.started_at, ended_at: c.ended_at, active: names(c.active), participants: names(c.participants) };
  };
  const needCall = (rootId: number) => {
    const call = callOf(rootId);
    if (!call) throw refuse("not_found", `у сообщения ${rootId} нет созвона`);
    return call;
  };
  const unread = async (ch: Channel) => {
    const read = (await bb.storage.kv.get<number>(`read:${ch.id}`)) ?? 0;
    const me = snap.me?.id ?? "";
    return (db.prepare(`SELECT COUNT(*) n FROM messages WHERE channel_id = ? AND id > ? AND NOT (author_kind = 'member' AND author_id = ?)`).get(ch.id, read, me) as { n: number }).n;
  };
  const needClient = () => {
    if (!client || !snap.me) throw refuse("invalid", "нет подключения к комнате: настройте team.env (bb team status)");
    return client;
  };

  /** A message from the local mirror, or from the room if it is not mirrored yet. */
  async function findMessage(id: number): Promise<Message | null> {
    const row = db.prepare(`SELECT * FROM messages WHERE id = ?`).get(id) as MsgRow | undefined;
    if (row) return decode(row);
    if (!client) return null;
    try {
      const r = await client.thread(id);
      r.messages.forEach(upsertMessage);
      return r.messages.find((m) => m.id === id) ?? null;
    } catch {
      return null;
    }
  }

  /** The default team for a message's issue: the channel's Linear route, the last one used, the first one. */
  async function defaultTeam(m: Message, teams: { id: string; key: string }[]) {
    const routed = integrations().linear_routes.find((r) => r.kind === "team" && r.channel_id === m.channel_id)?.key;
    const last = await bb.storage.kv.get<string>("linear:lastTeam");
    return teams.find((t) => t.key === routed) ?? teams.find((t) => t.id === last) ?? teams[0] ?? null;
  }

  /**
   * A person turns a chat message into a Linear issue with their own Linear key,
   * then the plugin replies in the message's thread with the issue link.
   */
  async function createIssueFrom(messageId: number, team: string, title?: string, description?: string) {
    const c = needClient();
    if (!integrationEnv().linear) throw refuse("invalid", "нет ключа Linear: bb secret request LINEAR_API_KEY --write-env ~/.bb/plugins/team/team.env");
    const m = await findMessage(messageId);
    if (!m) throw refuse("not_found", `сообщение ${messageId} не найдено`);
    const teams = await unfurler.linearTeams();
    const t = teams.find((x) => x.id === team || x.key === team.toUpperCase());
    if (!t) throw refuse("invalid", `команды Linear ${team} нет среди доступных: ${teams.map((x) => x.key).join(", ") || "—"}`);
    const draft = issueDraft(m, { channel: channelById(m.channel_id)?.name ?? "general", author: authorOf(m) });
    const issue = await unfurler.createLinearIssue({ teamId: t.id, title: (title ?? draft.title).trim().slice(0, 255), description: description ?? draft.description });
    await bb.storage.kv.set("linear:lastTeam", t.id);
    log("issue", `${issue.identifier} from message ${m.id}`);
    let replyId: number | null = null;
    try {
      const r = await c.post({ channel: m.channel_id, text: issueReply(issue.identifier, issue.url), root_id: m.root_id ?? m.id });
      upsertMessage(r.message);
      replyId = r.message.id;
      changed();
    } catch (e) {
      log("warn", `issue ${issue.identifier} created, reply not posted: ${errText(e)}`);
    }
    return { identifier: issue.identifier, url: issue.url, replyId };
  }

  async function applyTask(c: RoomClient, messageId: number, action: (typeof TASK_ACTIONS)[number]) {
    const { task } = await c.setTask(messageId, action);
    const m = await findMessage(messageId);
    if (task) upsertTask(task);
    else if (m) dropTask(m.root_id ?? m.id);
    changed();
    return task;
  }
  /** «Отдать моему агенту»: the room posts the mention as this person, so the call is the owner's own. */
  async function giveToAgent(c: RoomClient, messageId: number, handle: string) {
    if (!localAgent(handle)) throw new RoomHttpError(400, `@${handle} не настроен в этом bb: «Команда» → «Мои агенты»`);
    const r = await c.assignAgent(messageId, handle);
    upsertMessage(r.message);
    r.invocations.forEach(upsertInvocation);
    upsertTask(r.task);
    changed();
    return r;
  }

  /** Everything «Сделать PR» needs for a finished guest call of this person's agent, or why it cannot be done. */
  async function prTarget(invocationId: string) {
    const row = db.prepare(`SELECT json FROM invocations WHERE id = ?`).get(invocationId) as { json: string } | undefined;
    const inv = row ? invocationSchema.parse(JSON.parse(row.json)) : null;
    if (!inv || inv.owner_id !== snap.me?.id) throw new Error("PR можно сделать только из вызова вашего агента");
    if (runMode(inv) !== "guest") throw new Error("это не гостевой вызов: его правки уже в вашем проекте");
    const key = prCopyKey(invocationId);
    if (!key) throw new Error("PR из этого вызова не сделать: он не завершён, в ветке идёт или был более новый вызов, копии уже нет или PR уже создан");
    const agent = agentById(inv.agent_id);
    const cfg = agent ? localAgent(agent.handle) : null;
    if (!agent || !cfg) throw new Error("агент не настроен в этом bb");
    const project = await threads.projectHost(repoOfKey(key) ?? cfg.project_id);
    if (!project.path) throw new Error("проект агента не на этой машине");
    const run = (...args: string[]) => gitIn(project.path!, ...args);
    const repo = githubRepo(await run("remote", "get-url", "origin").catch(() => ""));
    const remote = await run("remote", "get-url", "--push", "origin").catch(() => "");
    if (!repo) throw new Error("PR умеет делать только в GitHub: у проекта нет remote origin на github.com");
    const name = await run("config", "user.name").catch(() => "");
    const email = await run("config", "user.email").catch(() => "");
    if (!name || !email) throw new Error("в git проекта не заданы user.name и user.email: без них коммит не от кого сделать");
    const requester = inv.requested_by_kind === "agent" ? `@${agentById(inv.requested_by_id)?.handle ?? "агент"}` : (memberById(inv.requested_by_id)?.name ?? null);
    return { key, agent: agent.handle, path: project.path, remote, repo, author: { name, email }, requester, channelId: inv.channel_id, channel: channelById(inv.channel_id)?.name ?? "general", rootId: inv.root_id };
  }

  bb.rpc.register(rpcContract, {
    issueDraft: async ({ messageId }) => {
      if (!integrationEnv().linear) throw refuse("invalid", "нет ключа Linear: попросите агента «подключи Linear к командному чату» (LINEAR_API_KEY в team.env)");
      const m = await findMessage(messageId);
      if (!m) throw refuse("not_found", `сообщение ${messageId} не найдено`);
      const teams = await unfurler.linearTeams(true);
      if (!teams.length) throw refuse("invalid", "ключ Linear не видит ни одной команды (или не подошёл): bb team status");
      const d = issueDraft(m, { channel: channelById(m.channel_id)?.name ?? "general", author: authorOf(m) });
      return { teams, teamId: (await defaultTeam(m, teams))?.id ?? null, ...d };
    },
    createIssue: async ({ messageId, teamId, title, description }) => {
      try {
        return await createIssueFrom(messageId, teamId, title, description);
      } catch (e) {
        if (e instanceof Refusal) throw e;
        throw refuse("invalid", errText(e));
      }
    },
    state: async ({ channel }) => {
      const cfg = config();
      const ch = channelOf(channel ?? "general") ?? snap.channels[0] ?? null;
      let messages: PageMessage[] = [];
      let invocations: PageInvocation[] = [];
      let cards: Record<string, PageCard> = {};
      const tasks = ch ? (db.prepare(`SELECT json FROM tasks WHERE channel_id = ?`).all(ch.id) as { json: string }[]).map((r) => pageTask(taskSchema.parse(JSON.parse(r.json)))) : [];
      const calls = ch ? (db.prepare(`SELECT json FROM calls WHERE channel_id = ?`).all(ch.id) as { json: string }[]).map((r) => pageCall(callSchema.parse(JSON.parse(r.json)))) : [];
      if (ch) {
        const roots = (db.prepare(`SELECT * FROM (SELECT * FROM messages WHERE channel_id = ? AND root_id IS NULL ORDER BY id DESC LIMIT 200) ORDER BY id`).all(ch.id) as MsgRow[]).map(decode);
        const counts = new Map(
          (db.prepare(`SELECT root_id, COUNT(*) n, MAX(created_at) last FROM messages WHERE channel_id = ? AND root_id IS NOT NULL GROUP BY root_id`).all(ch.id) as { root_id: number; n: number; last: number }[]).map((r) => [r.root_id, r]),
        );
        messages = roots.map((m) => pageMessage(m, counts.get(m.id)));
        cards = cardsFor(roots);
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
          .map((a) => {
            const l = a.owner_id === snap.me?.id ? localAgent(a.handle) : null;
            return { ...a, owner: memberById(a.owner_id)?.name ?? "?", mine: a.owner_id === snap.me?.id, local: l ? { ...l, extra_project_ids: extraProjects(l) } : null };
          }),
        channel: ch?.name ?? "general",
        messages,
        invocations,
        cards,
        tasks,
        calls,
        linear: !!integrationEnv().linear,
        update: updater.view(),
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
          if (r.task) upsertTask(r.task);
          else if (r.task === null) dropTask(rootId);
        } catch {
          // offline: show the local copy
        }
      }
      const raw = (db.prepare(`SELECT * FROM messages WHERE id = ? OR root_id = ? ORDER BY id`).all(rootId, rootId) as MsgRow[]).map(decode);
      const invs = (db.prepare(`SELECT json FROM invocations WHERE root_id = ? ORDER BY updated_at`).all(rootId) as { json: string }[]).map((r) => pageInvocation(invocationSchema.parse(JSON.parse(r.json))));
      const task = taskOf(rootId);
      const call = callOf(rootId);
      return { messages: raw.map((m) => pageMessage(m)), invocations: invs, cards: cardsFor(raw), task: task ? pageTask(task) : null, call: call ? pageCall(call) : null };
    },
    post: ({ channel, text, rootId, files }) => whileSending(async () => {
      const c = needClient();
      try {
        const ids: string[] = [];
        for (const f of files ?? []) {
          const bytes = Buffer.from(f.dataBase64, "base64");
          if (bytes.length > MAX_FILE_BYTES) throw refuse("invalid", `${f.name}: больше 25 МБ`);
          ids.push((await c.upload(new Uint8Array(bytes), f.name, guessMime(f.name, f.mime))).file.id);
        }
        const r = await c.post({ channel: channel.replace(/^#/, ""), text, root_id: rootId ?? null, file_ids: ids });
        upsertMessage(r.message);
        r.invocations.forEach(upsertInvocation);
        await bb.storage.kv.set(`read:${r.message.channel_id}`, r.message.id);
        changed();
        return { messageId: r.message.id, skipped: r.skipped, invoked: r.invocations.map((i) => agentById(i.agent_id)?.handle ?? i.agent_id) };
      } catch (e) {
        if (e instanceof Refusal || (e instanceof RoomHttpError && e.permanent)) throw asRefusal(e);
        return { ...(await recoverLostPost(e)), skipped: [], invoked: [] };
      }
    }),
    setTask: async ({ messageId, action }) => {
      const c = needClient();
      try {
        await applyTask(c, messageId, action);
        return { ok: true };
      } catch (e) {
        throw asRefusal(e);
      }
    },
    assignAgent: async ({ messageId, handle }) => {
      const c = needClient();
      try {
        await giveToAgent(c, messageId, handle);
        return { message: `ветка отдана @${handle}` };
      } catch (e) {
        throw asRefusal(e);
      }
    },
    callStart: async ({ channel }) => {
      const c = needClient();
      try {
        const r = await c.startCall(channel.replace(/^#/, ""));
        upsertMessage(r.message);
        upsertCall(r.call);
        await bb.storage.kv.set(`read:${r.message.channel_id}`, r.message.id);
        changed();
        return { ok: true };
      } catch (e) {
        if (e instanceof RoomHttpError && e.status === 404) throw refuse("invalid", "сервер комнаты ещё не умеет созвоны: его нужно обновить до 0.7");
        throw asRefusal(e);
      }
    },
    callJoin: async ({ rootId }) => {
      const c = needClient();
      try {
        const r = await c.joinCall(needCall(rootId).id);
        return { url: "url" in r ? r.url : `${c.url}${r.path}` };
      } catch (e) {
        throw asRefusal(e);
      }
    },
    callEnd: async ({ rootId }) => {
      const c = needClient();
      try {
        upsertCall((await c.endCall(needCall(rootId).id)).call);
        changed();
        return { ok: true };
      } catch (e) {
        throw asRefusal(e);
      }
    },
    callTranscribe: ({ rootId, name, mime, dataBase64 }) => whileSending(async () => {
      const c = needClient();
      const call = needCall(rootId);
      const bytes = Buffer.from(dataBase64, "base64");
      if (!bytes.length || bytes.length > MAX_FILE_BYTES) throw refuse("invalid", `${name}: пустой файл или больше 25 МБ`);
      let text: string;
      try {
        text = await transcribe(cliPath, new Uint8Array(bytes), name, mime);
      } catch (e) {
        throw refuse("invalid", `не расшифровалось: ${errText(e)}`);
      }
      try {
        const p = transcriptPost(text, name);
        const { file } = await c.upload(p.file.bytes, p.file.name, p.file.mime);
        const r = await c.post({ channel: call.channel_id, root_id: rootId, text: p.text, file_ids: [file.id] });
        upsertMessage(r.message);
        changed();
        return { ok: true };
      } catch (e) {
        throw asRefusal(e);
      }
    }),
    callTasks: ({ rootId, titles }) => whileSending(async () => {
      const c = needClient();
      const call = needCall(rootId);
      let created = 0;
      for (const [i, title] of titles.entries()) {
        try {
          const r = await c.post({ channel: call.channel_id, text: callTaskText(title, rootId) });
          upsertMessage(r.message);
          created++;
          await applyTask(c, r.message.id, "take");
        } catch (e) {
          changed();
          return { created, left: titles.slice(Math.max(created, i)), error: errText(e) };
        }
      }
      changed();
      return { created, left: [], error: null };
    }),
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
    saveAgent: async ({ handle, title, projectId, preset, policy, channels, extraProjectIds }) => {
      const c = needClient();
      handle = handle.trim().toLowerCase().replace(/^@/, "");
      const existing = snap.agents.find((a) => a.handle === handle && !a.removed_at);
      if (existing && existing.owner_id !== snap.me!.id) throw refuse("conflict", `@${handle} уже занят другим участником`);
      try {
        const a = existing ? (await c.updateAgent(handle, { title: title ?? existing.title, ...(policy ? { policy } : {}) })).agent : (await c.addAgent(handle, title ?? "")).agent;
        if (!existing && policy) await c.updateAgent(handle, { policy });
        const extras = extraProjectIds ? JSON.stringify([...new Set(extraProjectIds)].filter((id) => id !== projectId)) : (localAgent(a.handle)?.extra_projects ?? null);
        db.prepare(
          `INSERT INTO local_agents (handle, project_id, preset, provider_id, model, reasoning, permission, created_at, extra_projects) VALUES (?, ?, ?, NULL, NULL, NULL, NULL, ?, ?)
           ON CONFLICT(handle) DO UPDATE SET project_id = excluded.project_id, preset = excluded.preset, extra_projects = excluded.extra_projects`,
        ).run(a.handle, projectId, preset ?? null, Date.now(), extras);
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
    requestAccess: async ({ handle, messageId }) => {
      const c = needClient();
      // the ask goes where the notice is: its channel and thread
      const m = await findMessage(messageId);
      const ch = m ? channelById(m.channel_id) : undefined;
      if (!m || !ch) throw refuse("not_found", `сообщение ${messageId} не найдено`);
      try {
        const r = await c.requestAccess(handle, ch.name, m.root_id);
        if (r.already_open) return { message: `@${handle} уже открыт для команды: напишите ему ещё раз` };
        if (r.duplicate) return { message: "Просьба уже отправлена хозяину (повтор не чаще раза в час)" };
        return { message: "Просьба отправлена: хозяин увидит её в канале" };
      } catch (e) {
        throw asRefusal(e);
      }
    },
    openAgent: async ({ handle }) => {
      const c = needClient();
      try {
        await c.updateAgent(handle, { policy: "all" });
        return { message: `@${handle} открыт для команды` };
      } catch (e) {
        throw asRefusal(e);
      }
    },
    prPreview: async ({ invocationId }) => {
      try {
        const t = await prTarget(invocationId);
        const p = await guests.diff(t.key);
        if (p.empty) throw new Error("агент не оставил изменений в копии: PR делать не из чего");
        return { agent: t.agent, repo: t.repo, base: p.base, title: defaultPrTitle(runs.run(invocationId)?.reply ?? "", t.agent), stat: p.stat, patch: p.shown, truncated: p.truncated, blocked: p.blocked, binary: p.binary, hash: p.hash };
      } catch (e) {
        throw refuse("invalid", scrubSecrets(errText(e)));
      }
    },
    prCreate: async ({ invocationId, hash, title }) => {
      try {
        const t = await prTarget(invocationId);
        // before anything leaves the machine: the PR can be opened at all
        await ghReady(t.path);
        const branch = prBranch(t.agent, title, invocationId);
        const stat = (await guests.diff(t.key)).stat;
        const { base } = await guests.publish(t.key, { hash, branch, message: `${title}\n\nPatch of the guest agent ${t.agent} (call ${invocationId}), confirmed by the agent's owner.`, remote: t.remote, source: t.path, author: t.author });
        let url: string;
        try {
          url = await ghPrCreate({ repo: t.repo, head: branch, base, title, body: prBody({ agent: t.agent, owner: snap.me?.name ?? "?", requester: t.requester, channel: t.channel, rootId: t.rootId, stat }), cwd: t.path });
        } catch (e) {
          // pushed, so the copy keeps the patch; say where the branch is
          throw new Error(`ветка ${branch} запушена в ${t.repo}, но PR не создан: ${errText(e)}. Создайте его вручную: ${compareUrl(t.repo, base, branch)}`);
        }
        runs.savePr(invocationId, url);
        // the thread sees where the patch went, whatever happens to the copy; best effort
        void client?.post({ channel: t.channelId, root_id: t.rootId, text: prPostText(t.agent, url) }).then((r) => upsertMessage(r.message)).catch(() => {});
        try {
          // only a quiet copy that still holds exactly the published patch is reset
          if (!(await guests.settle(t.key, hash, () => !runs.openIn(t.key)))) log("warn", `PR ${url}: the copy changed since the preview, left as it is`);
        } catch (e) {
          log("warn", `PR ${url}: the copy was not reset: ${errText(e)}`);
        }
        changed();
        return { url };
      } catch (e) {
        throw refuse("invalid", scrubSecrets(errText(e)));
      }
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
    update: async ({ action }) => {
      try {
        let msg = "";
        if (action === "check") {
          const v = await updater.check(true);
          msg = v.state === "available" ? `доступна версия ${v.target}` : (v.note ?? `последняя версия: ${v.installed}`);
        } else if (action === "apply") msg = await updater.apply();
        else if (action === "dismiss") await updater.dismiss();
        else {
          await updater.setAuto(action === "auto-on");
          msg = action === "auto-on" ? "буду обновлять автоматически" : "автоматически обновлять не буду";
        }
        return { message: msg, update: updater.view() };
      } catch (e) {
        throw refuse("invalid", errText(e));
      }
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
            return `@${a.handle.padEnd(16)} owner @${memberById(a.owner_id)?.name ?? "?"}  ${a.policy}  ${chs || "(no channels)"}${l ? `  project ${[l.project_id, ...extraProjects(l)].join(" ")}${l.preset ? ` preset ${l.preset}` : ""}` : ""}`;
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
      post: (channel, text, root) =>
        whileSending(async () => {
          if (!client) throw new Error("not configured: see bb team status");
          const r = await client.post({ channel, text, root_id: root });
          upsertMessage(r.message);
          changed();
          return r;
        }),
      update: {
        view: () => updater.view(),
        check: () => updater.check(true),
        apply: () => updater.apply(),
        setAuto: (on) => updater.setAuto(on),
      },
      insideTeamThread,
      insideTeamWorkspace,
      taskText: (messageId) => {
        const t = taskOf(messageId);
        return t ? `${TASK_LABEL[t.status]} @${memberById(t.assignee_id)?.name ?? "?"}` : null;
      },
      setTask: async (messageId, action) => {
        if (!client) throw new Error("not configured: see bb team status");
        return applyTask(client, messageId, action);
      },
      assign: async (messageId, handle) => {
        if (!client) throw new Error("not configured: see bb team status");
        return giveToAgent(client, messageId, handle);
      },
      cancel: async (id) => {
        if (!client) throw new Error("not configured: see bb team status");
        return (await client.cancel(id)).invocation;
      },
      reconnect: connect,
      integrationsText: async () => {
        const env = integrationEnv();
        const gh = await githubAuth();
        let linear = env.linear ? "LINEAR_API_KEY set" : "MISSING (LINEAR_API_KEY in team.env): no Linear cards, no issues from chat";
        if (env.linear)
          try {
            linear += ` (as ${(await unfurler.linearViewer()) ?? "?"}; teams ${(await unfurler.linearTeams(true)).map((t) => t.key).join(" ") || "-"})`;
          } catch (e) {
            linear += ` (${errText(e)})`;
          }
        const i = integrations();
        const routes = i.linear_routes.map((r) => `${r.kind === "team" ? r.key : `project ${r.key}`}→#${channelById(r.channel_id)?.name ?? "?"}`).join(" ") || "-";
        return [
          `github: ${gh.source === "team.env" ? "GITHUB_TOKEN from team.env" : gh.source === "gh" ? "token of the gh CLI" : "anonymous: public repos only, 60 requests/hour"}`,
          `linear: ${linear}`,
          `room: linear webhook ${i.linear_webhook ? "on" : "off"}; routes ${routes}; shared ${i.shared.map((x) => `${x.kind}:${x.key}`).join(" ") || "-"}`,
        ].join("\n");
      },
      createIssue: async (messageId, team, title) => {
        if (!team) {
          const m = await findMessage(messageId);
          const t = m ? await defaultTeam(m, await unfurler.linearTeams()) : null;
          if (!t) throw new Error("no Linear team: pass --team KEY");
          team = t.key;
        }
        return createIssueFrom(messageId, team, title ?? undefined);
      },
    }),
  );

  if (!config()) bb.status.needsConfiguration(`team chat is not configured: ${ENV_FILE} needs TEAM_URL and TEAM_TOKEN`);
}
