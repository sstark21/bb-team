// Room: the team chat's state and rules, independent of HTTP.
//
// One SQLite database holds members (people with tokens), agents (handles
// owned by a member), channels, messages with threads, file metadata,
// agent invocations and an append-only event log. Clients catch up after a
// disconnect by reading events after their last seen id.
import { Database } from "bun:sqlite";
import { createHash, randomBytes } from "node:crypto";

import {
  MAX_CHAIN_DEPTH,
  MAX_TEXT,
  DEFAULT_AGENT_POLICY,
  guessMime,
  RESERVED_NAMES,
  type AccessRequestResult,
  type Agent,
  type Author,
  type Channel,
  type FileMeta,
  type Integrations,
  type Invocation,
  type InvocationStatus,
  type LinearRoute,
  type Member,
  type Message,
  type MessageMeta,
  type RawRoomEvent,
  type SharedSource,
  type Skip,
  type Task,
  type TaskAction,
} from "../../plugin/lib/protocol";

export { MAX_CHAIN_DEPTH, MAX_TEXT };
export type { Agent, Channel, FileMeta, Invocation, InvocationStatus, Member, Message, Skip, Task };
export type RoomEvent = RawRoomEvent;

export const SERVER_VERSION = "0.7.0";
/** 0.6: guest calls run behind the guard of 0.6; older plugins run them in a worktree without it. */
export const MIN_PLUGIN_VERSION = "0.6.0";
/** Older plugins run calls not from the owner without the guard (lib/guest.ts), and 0.7.0 adds the «patch, not PR» rules and note. Keep equal to the plugin version of the release (PR #12 ships 0.7.0 too). */
export const MIN_GUEST_PLUGIN_VERSION = "0.7.0";
/** Invocations of one agent per hour by people other than its owner. */
export const GUEST_CALLS_PER_HOUR = 20;
/** Invocations of one agent per hour by its owner: stops loops even if a guard is bypassed. */
export const OWNER_CALLS_PER_HOUR = 60;
/** Bytes one member may upload per 24 hours. */
export const UPLOAD_BYTES_PER_DAY = 1024 * 1024 * 1024;

export class RoomError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const id = (prefix: string) => `${prefix}_${randomBytes(8).toString("hex")}`;
export const NAME_RE = /^[a-z0-9][a-z0-9_.-]{1,31}$/;
const MENTION_RE = /(^|[^a-zA-Z0-9_.@-])@([a-zA-Z0-9][a-zA-Z0-9_.-]{1,31})/g;

/** Handles mentioned in a text, lowercased, unique, in order. Trailing dots are punctuation. */
export function parseMentions(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(MENTION_RE)) {
    const h = m[2]!.replace(/[.]+$/, "").toLowerCase();
    if (h && !out.includes(h)) out.push(h);
  }
  return out;
}

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS members (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, token_sha256 TEXT UNIQUE, is_admin INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, revoked_at INTEGER)`,
  `CREATE TABLE IF NOT EXISTS agents (id TEXT PRIMARY KEY, handle TEXT NOT NULL UNIQUE, owner_id TEXT NOT NULL, title TEXT NOT NULL DEFAULT '', policy TEXT NOT NULL DEFAULT 'all', created_at INTEGER NOT NULL, removed_at INTEGER)`,
  `CREATE TABLE IF NOT EXISTS channels (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, topic TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS channel_agents (channel_id TEXT NOT NULL, agent_id TEXT NOT NULL, added_by TEXT NOT NULL, added_at INTEGER NOT NULL, PRIMARY KEY (channel_id, agent_id))`,
  `CREATE TABLE IF NOT EXISTS messages (id INTEGER PRIMARY KEY AUTOINCREMENT, channel_id TEXT NOT NULL, root_id INTEGER, author_kind TEXT NOT NULL, author_id TEXT NOT NULL, text TEXT NOT NULL, mentions TEXT NOT NULL DEFAULT '[]', files TEXT NOT NULL DEFAULT '[]', invocation_id TEXT, created_at INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS messages_channel ON messages (channel_id, id)`,
  `CREATE INDEX IF NOT EXISTS messages_root ON messages (root_id, id)`,
  `CREATE TABLE IF NOT EXISTS files (id TEXT PRIMARY KEY, sha256 TEXT NOT NULL, name TEXT NOT NULL, mime TEXT NOT NULL, size INTEGER NOT NULL, uploader_id TEXT NOT NULL, created_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS invocations (id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, owner_id TEXT NOT NULL, channel_id TEXT NOT NULL, root_id INTEGER NOT NULL, message_id INTEGER NOT NULL, requested_by_kind TEXT NOT NULL, requested_by_id TEXT NOT NULL, depth INTEGER NOT NULL, status TEXT NOT NULL, error TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS invocations_owner ON invocations (owner_id, status)`,
  `CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY AUTOINCREMENT, type TEXT NOT NULL, payload TEXT NOT NULL, created_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS linear_routes (kind TEXT NOT NULL, key TEXT NOT NULL, channel_id TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (kind, key))`,
  `CREATE TABLE IF NOT EXISTS shared_sources (kind TEXT NOT NULL, key TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (kind, key))`,
  `CREATE TABLE IF NOT EXISTS webhook_deliveries (id TEXT PRIMARY KEY, at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS access_requests (agent_id TEXT NOT NULL, requester_id TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (agent_id, requester_id))`,
  `CREATE TABLE IF NOT EXISTS tasks (root_id INTEGER PRIMARY KEY, channel_id TEXT NOT NULL, status TEXT NOT NULL, assignee_id TEXT NOT NULL, agent_id TEXT, updated_by TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`,
];
// Columns added after the first release; each runs once.
const ADDED_COLUMNS: [table: string, column: string, ddl: string][] = [
  ["messages", "final", "ALTER TABLE messages ADD COLUMN final INTEGER NOT NULL DEFAULT 0"],
  ["members", "token_gen", "ALTER TABLE members ADD COLUMN token_gen INTEGER NOT NULL DEFAULT 1"],
  ["invocations", "claimed_by", "ALTER TABLE invocations ADD COLUMN claimed_by TEXT"],
  ["invocations", "assigned", "ALTER TABLE invocations ADD COLUMN assigned INTEGER NOT NULL DEFAULT 0"],
  ["messages", "meta", "ALTER TABLE messages ADD COLUMN meta TEXT"],
];
const AFTER_COLUMNS = [
  // at most one final answer per invocation: a retried post returns the first one
  `CREATE UNIQUE INDEX IF NOT EXISTS messages_final ON messages (invocation_id) WHERE final = 1`,
];

type MessageRow = Omit<Message, "mentions" | "files" | "meta"> & { mentions: string; files: string; meta: string | null };
/** Integrations that post into channels. */
export const APPS = ["linear", "team"] as const;
export type App = (typeof APPS)[number];
export const LINEAR_KEY_RE = /^[A-Z][A-Z0-9]{0,9}$/;
export const GITHUB_SOURCE_RE = /^[a-z0-9][a-z0-9-]{0,38}\/(\*|[a-z0-9._-]{1,100})$/;

/** File names are shown to people and agents: no control characters, separators or leading dots. */
export function cleanFileName(raw: string): string {
  const name = raw
    .normalize("NFC")
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, " ")
    .replace(/[/\\<>]/g, "_")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^\.+/, "_")
    .slice(0, 120);
  return name || "file";
}

export class Room {
  readonly db: Database;
  /** Called after every appended event (the HTTP layer fans it out over WebSocket). */
  onEvent: (e: RoomEvent) => void = () => {};
  /**
   * The server has a Linear signing secret. Kept in the database, so `team-admin`
   * (another process, maybe another environment) reports what the server does.
   */
  get linearWebhook(): boolean {
    return (this.db.query(`SELECT value FROM meta WHERE key = 'linear_webhook'`).get() as { value: string } | null)?.value === "1";
  }
  set linearWebhook(on: boolean) {
    if (on === this.linearWebhook) return;
    this.db.query(`INSERT INTO meta (key, value) VALUES ('linear_webhook', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(on ? "1" : "0");
    this.integrationsChanged();
  }
  now: () => number = () => Date.now();
  /** Whether anyone but the owner may call an agent (TEAM_GUEST_CALLS of the server). */
  guestCalls = false;

  constructor(path: string) {
    this.db = new Database(path, { create: true, strict: true });
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
    for (const s of SCHEMA) this.db.exec(s);
    for (const [table, column, ddl] of ADDED_COLUMNS) {
      const cols = this.db.query(`PRAGMA table_info(${table})`).all() as { name: string }[];
      if (!cols.some((c) => c.name === column)) this.db.exec(ddl);
    }
    for (const s of AFTER_COLUMNS) this.db.exec(s);
    if (!this.instance()) this.newInstance();
    this.closePreSeatCalls();
    if (!this.channelByName("general")) this.db.query(`INSERT INTO channels (id, name, topic, created_at) VALUES (?, 'general', 'Общий канал команды', ?)`).run(id("ch"), this.now());
  }

  close() {
    this.db.close();
  }

  /**
   * Id of this copy of the database. A restored backup carries a different
   * one (runBackup rewrites it in the copy), so clients notice that event ids
   * went back and reload instead of silently skipping events.
   */
  instance(): string {
    return (this.db.query(`SELECT value FROM meta WHERE key = 'instance'`).get() as { value: string } | null)?.value ?? "";
  }
  newInstance(): string {
    const v = randomBytes(8).toString("hex");
    this.db.query(`INSERT INTO meta (key, value) VALUES ('instance', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(v);
    return v;
  }

  /**
   * Once: calls taken before 0.3 have no seat, so no bb would ever close them
   * as lost. They are closed here with a note.
   */
  private closePreSeatCalls() {
    if (this.db.query(`SELECT 1 FROM meta WHERE key = 'pre_seat_calls_closed'`).get()) return;
    const open = this.db.query(`SELECT id FROM invocations WHERE claimed_by IS NULL AND status IN ('delivered', 'running', 'needs_owner')`).all() as { id: string }[];
    for (const { id } of open) {
      this.db.query(`UPDATE invocations SET status = 'failed', error = ?, updated_at = ? WHERE id = ?`).run("закрыт при обновлении сервера: вызов был взят старой версией плагина", this.now(), id);
      this.emit("invocation.updated", { invocation: this.invocation(id)! });
    }
    this.db.query(`INSERT INTO meta (key, value) VALUES ('pre_seat_calls_closed', ?)`).run(String(open.length));
  }

  /** Called when a member's token stops working (revoke, rotate); the HTTP layer closes their sockets. */
  onCredentialsChanged: (memberId: string, reason: "revoked" | "token changed") => void = () => {};

  // ------------------------------------------------------------ members

  /** New member with a fresh token. The token is returned once and stored only as sha256. */
  addMember(name: string, opts: { admin?: boolean } = {}): { member: Member; token: string } {
    name = name.trim().toLowerCase();
    if (!NAME_RE.test(name)) throw new RoomError(400, "name: 2–32 chars, a-z 0-9 _ . -, starts with a letter or digit");
    if (RESERVED_NAMES.includes(name)) throw new RoomError(400, `name ${name} is reserved`);
    if (this.handleTaken(name)) throw new RoomError(409, `name ${name} is taken`);
    const token = `tm_${randomBytes(32).toString("hex")}`;
    const m = { id: id("m"), name, created_at: this.now() };
    this.db.query(`INSERT INTO members (id, name, token_sha256, is_admin, created_at) VALUES (?, ?, ?, ?, ?)`).run(m.id, name, sha256(token), opts.admin ? 1 : 0, m.created_at);
    const member = this.member(m.id)!;
    this.emit("member.updated", { member });
    return { member, token };
  }

  /** New token for an existing member; the old one stops working at once. */
  rotateToken(name: string): string {
    const m = this.memberByName(name);
    if (!m || m.revoked_at) throw new RoomError(404, `no active member ${name}`);
    const token = `tm_${randomBytes(32).toString("hex")}`;
    this.db.query(`UPDATE members SET token_sha256 = ?, token_gen = token_gen + 1 WHERE id = ?`).run(sha256(token), m.id);
    this.onCredentialsChanged(m.id, "token changed");
    return token;
  }

  revokeMember(name: string): Member {
    const m = this.memberByName(name);
    if (!m) throw new RoomError(404, `no member ${name}`);
    if (!m.revoked_at) this.db.query(`UPDATE members SET revoked_at = ?, token_sha256 = NULL, token_gen = token_gen + 1 WHERE id = ?`).run(this.now(), m.id);
    this.onCredentialsChanged(m.id, "revoked");
    const member = this.member(m.id)!;
    this.emit("member.updated", { member });
    return member;
  }

  authenticate(token: string | null | undefined): Member | null {
    if (!token || !token.startsWith("tm_")) return null;
    return (this.db.query(`SELECT id, name, created_at, revoked_at, is_admin FROM members WHERE token_sha256 = ? AND revoked_at IS NULL`).get(sha256(token)) as Member | null) ?? null;
  }

  member(id: string): Member | null {
    return (this.db.query(`SELECT id, name, created_at, revoked_at, is_admin FROM members WHERE id = ?`).get(id) as Member | null) ?? null;
  }
  memberByName(name: string): Member | null {
    return (this.db.query(`SELECT id, name, created_at, revoked_at, is_admin FROM members WHERE name = ?`).get(name.toLowerCase()) as Member | null) ?? null;
  }
  members(): Member[] {
    return this.db.query(`SELECT id, name, created_at, revoked_at, is_admin FROM members ORDER BY name`).all() as Member[];
  }
  /** Token generation; a socket opened under an older generation must close. */
  tokenGen(memberId: string): number | null {
    return (this.db.query(`SELECT token_gen FROM members WHERE id = ? AND revoked_at IS NULL`).get(memberId) as { token_gen: number } | null)?.token_gen ?? null;
  }

  isActive(memberId: string): boolean {
    const m = this.member(memberId);
    return !!m && !m.revoked_at;
  }

  private handleTaken(name: string): boolean {
    return !!this.db.query(`SELECT 1 FROM members WHERE name = ? UNION SELECT 1 FROM agents WHERE handle = ?`).get(name, name);
  }

  // ------------------------------------------------------------ agents

  addAgent(owner: Member, handle: string, title = ""): Agent {
    handle = handle.trim().toLowerCase().replace(/^@/, "");
    if (!NAME_RE.test(handle)) throw new RoomError(400, "handle: 2–32 chars, a-z 0-9 _ . -");
    if (RESERVED_NAMES.includes(handle)) throw new RoomError(400, `handle ${handle} is reserved`);
    const old = this.agentByHandle(handle);
    if (old?.removed_at && old.owner_id === owner.id) {
      this.db.query(`UPDATE agents SET removed_at = NULL, title = ? WHERE id = ?`).run(title.slice(0, 200), old.id);
    } else {
      if (this.handleTaken(handle)) throw new RoomError(409, `handle ${handle} is taken`);
      this.db.query(`INSERT INTO agents (id, handle, owner_id, title, policy, created_at) VALUES (?, ?, ?, ?, ?, ?)`).run(id("a"), handle, owner.id, title.slice(0, 200), DEFAULT_AGENT_POLICY, this.now());
    }
    const agent = this.agentByHandle(handle)!;
    this.emit("agent.updated", { agent });
    return agent;
  }

  updateAgent(owner: Member, handle: string, patch: { title?: string; policy?: "all" | "owner" }): Agent {
    const a = this.ownAgent(owner, handle);
    if (patch.title !== undefined) this.db.query(`UPDATE agents SET title = ? WHERE id = ?`).run(patch.title.slice(0, 200), a.id);
    if (patch.policy !== undefined) {
      if (patch.policy !== "all" && patch.policy !== "owner") throw new RoomError(400, "policy is all or owner");
      this.db.query(`UPDATE agents SET policy = ? WHERE id = ?`).run(patch.policy, a.id);
      // Closing an agent also drops guest calls nobody has taken yet.
      if (patch.policy === "owner") {
        const queued = this.db.query(`SELECT id FROM invocations WHERE agent_id = ? AND status = 'queued' AND NOT (requested_by_kind = 'member' AND requested_by_id = owner_id)`).all(a.id) as { id: string }[];
        for (const q of queued) this.closeInvocation(q.id, "агент закрыт хозяином для команды");
      }
    }
    const agent = this.agentByHandle(a.handle)!;
    this.emit("agent.updated", { agent });
    return agent;
  }

  removeAgent(owner: Member, handle: string): Agent {
    const a = this.ownAgent(owner, handle);
    this.db.query(`UPDATE agents SET removed_at = ? WHERE id = ?`).run(this.now(), a.id);
    this.db.query(`DELETE FROM channel_agents WHERE agent_id = ?`).run(a.id);
    // a removed agent never runs: its waiting calls (any caller) are closed, like when an agent is closed to the team
    const queued = this.db.query(`SELECT id FROM invocations WHERE agent_id = ? AND status = 'queued'`).all(a.id) as { id: string }[];
    for (const q of queued) this.closeInvocation(q.id, "агент удалён хозяином");
    const agent = this.agentByHandle(a.handle)!;
    this.emit("agent.updated", { agent });
    for (const c of this.channels()) this.emit("channel.updated", { channel: c });
    return agent;
  }

  private ownAgent(owner: Member, handle: string): Agent {
    const a = this.agentByHandle(handle.replace(/^@/, ""));
    if (!a || a.removed_at) throw new RoomError(404, `no agent ${handle}`);
    if (a.owner_id !== owner.id) throw new RoomError(403, `only the owner of @${a.handle} can change it`);
    return a;
  }

  agentByHandle(handle: string): Agent | null {
    return (this.db.query(`SELECT * FROM agents WHERE handle = ?`).get(handle.toLowerCase()) as Agent | null) ?? null;
  }
  agent(id: string): Agent | null {
    return (this.db.query(`SELECT * FROM agents WHERE id = ?`).get(id) as Agent | null) ?? null;
  }
  agents(): Agent[] {
    return this.db.query(`SELECT * FROM agents ORDER BY handle`).all() as Agent[];
  }

  // ------------------------------------------------------------ channels

  addChannel(name: string, topic = ""): Channel {
    name = name.trim().toLowerCase().replace(/^#/, "");
    if (!NAME_RE.test(name)) throw new RoomError(400, "channel name: 2–32 chars, a-z 0-9 _ . -");
    if (this.channelByName(name)) throw new RoomError(409, `channel ${name} exists`);
    this.db.query(`INSERT INTO channels (id, name, topic, created_at) VALUES (?, ?, ?, ?)`).run(id("ch"), name, topic, this.now());
    const channel = this.channelByName(name)!;
    this.emit("channel.updated", { channel });
    return channel;
  }

  channelByName(name: string): Channel | null {
    const c = this.db.query(`SELECT * FROM channels WHERE name = ?`).get(name.toLowerCase().replace(/^#/, "")) as Omit<Channel, "agent_ids"> | null;
    return c ? this.withAgents(c) : null;
  }
  channel(id: string): Channel | null {
    const c = this.db.query(`SELECT * FROM channels WHERE id = ?`).get(id) as Omit<Channel, "agent_ids"> | null;
    return c ? this.withAgents(c) : null;
  }
  channels(): Channel[] {
    return (this.db.query(`SELECT * FROM channels ORDER BY name`).all() as Omit<Channel, "agent_ids">[]).map((c) => this.withAgents(c));
  }
  private withAgents(c: Omit<Channel, "agent_ids">): Channel {
    const rows = this.db.query(`SELECT agent_id FROM channel_agents WHERE channel_id = ? ORDER BY added_at`).all(c.id) as { agent_id: string }[];
    return { ...c, agent_ids: rows.map((r) => r.agent_id) };
  }

  /** Safe mode: only the agent's owner adds it to a channel or removes it. */
  setChannelAgent(owner: Member, channelName: string, handle: string, present: boolean): Channel {
    const ch = this.channelByName(channelName);
    if (!ch) throw new RoomError(404, `no channel ${channelName}`);
    const a = this.ownAgent(owner, handle);
    if (present) this.db.query(`INSERT OR IGNORE INTO channel_agents (channel_id, agent_id, added_by, added_at) VALUES (?, ?, ?, ?)`).run(ch.id, a.id, owner.id, this.now());
    else this.db.query(`DELETE FROM channel_agents WHERE channel_id = ? AND agent_id = ?`).run(ch.id, a.id);
    const channel = this.channel(ch.id)!;
    this.emit("channel.updated", { channel });
    return channel;
  }

  // ------------------------------------------------------------ files

  addFile(uploader: Member, meta: { sha256: string; name: string; mime: string; size: number }): FileMeta {
    const name = cleanFileName(meta.name);
    this.checkUploadQuota(uploader, meta.size);
    const f: FileMeta = { id: id("f"), sha256: meta.sha256, name, mime: guessMime(name, meta.mime).slice(0, 100), size: meta.size, uploader_id: uploader.id, created_at: this.now() };
    this.db.query(`INSERT INTO files (id, sha256, name, mime, size, uploader_id, created_at) VALUES ($id, $sha256, $name, $mime, $size, $uploader_id, $created_at)`).run(f);
    return f;
  }
  /** Throws 429 when this upload would exceed the member's daily quota. Called before bytes touch the disk. */
  checkUploadQuota(uploader: Member, size: number) {
    const used = (this.db.query(`SELECT COALESCE(SUM(size), 0) n FROM files WHERE uploader_id = ? AND created_at > ?`).get(uploader.id, this.now() - 86400_000) as { n: number }).n;
    if (used + size > UPLOAD_BYTES_PER_DAY) throw new RoomError(429, "upload quota: 1 GB per 24 hours");
  }
  /** Drop a file record whose bytes could not be written. */
  removeFile(id: string) {
    this.db.query(`DELETE FROM files WHERE id = ?`).run(id);
  }
  /** Any file record still points at these bytes. */
  shaInUse(sha: string): boolean {
    return !!this.db.query(`SELECT 1 FROM files WHERE sha256 = ? LIMIT 1`).get(sha);
  }

  file(id: string): FileMeta | null {
    return (this.db.query(`SELECT * FROM files WHERE id = ?`).get(id) as FileMeta | null) ?? null;
  }

  // ------------------------------------------------------------ messages

  /**
   * Post a message as a member, or as one of the member's agents (`asAgent`).
   * Mentions of agents in the channel become invocations queued for the
   * agent owner's bb. Returns the message, new invocations and skipped mentions.
   */
  postMessage(
    caller: Member,
    input: { channel: string; text: string; root_id?: number | null; file_ids?: string[]; as_agent?: string | null; invocation_id?: string | null; final?: boolean },
    // set by the room itself, never taken from a request
    opts: { assigned?: boolean } = {},
  ): { message: Message; invocations: Invocation[]; skipped: Skip[]; duplicate?: boolean } {
    const ch = this.channelByName(input.channel) ?? this.channel(input.channel);
    if (!ch) throw new RoomError(404, `no channel ${input.channel}`);
    const text = (input.text ?? "").trim();
    const fileIds = [...new Set(input.file_ids ?? [])];
    if (!text && !fileIds.length) throw new RoomError(400, "empty message");
    if (text.length > MAX_TEXT) throw new RoomError(413, `text is longer than ${MAX_TEXT} chars`);
    if (fileIds.length > 10) throw new RoomError(400, "at most 10 files per message");
    const files = fileIds.map((fid) => this.file(fid) ?? (() => { throw new RoomError(400, `no file ${fid}`); })());

    let author: Author = { kind: "member", id: caller.id };
    let parentInvocation: Invocation | null = null;
    if (input.as_agent) {
      const a = this.ownAgent(caller, input.as_agent);
      author = { kind: "agent", id: a.id };
      if (input.invocation_id) {
        parentInvocation = this.invocation(input.invocation_id);
        if (!parentInvocation || parentInvocation.agent_id !== a.id) throw new RoomError(400, "invocation does not belong to this agent");
      }
    } else if (input.invocation_id) throw new RoomError(400, "invocation_id needs as_agent");
    if (input.final && !parentInvocation) throw new RoomError(400, "final needs as_agent and invocation_id");
    if (input.final) {
      // A retried final answer (lost response, plugin restart) returns the first one.
      const prev = this.db.query(`SELECT * FROM messages WHERE invocation_id = ? AND final = 1`).get(parentInvocation!.id) as MessageRow | null;
      if (prev) return { message: this.decode(prev), invocations: [], skipped: [], duplicate: true };
    }
    // An agent post outside a call cannot start a long chain: it counts as the last allowed step.
    const parentDepth = author.kind === "agent" ? (parentInvocation?.depth ?? MAX_CHAIN_DEPTH - 1) : 0;

    let rootId: number | null = null;
    if (input.root_id) {
      const root = this.message(input.root_id);
      if (!root || root.channel_id !== ch.id) throw new RoomError(400, "root message is not in this channel");
      rootId = root.root_id ?? root.id;
    } else if (parentInvocation) rootId = parentInvocation.root_id;

    const mentions = parseMentions(text);
    const now = this.now();
    const res = this.db
      .query(`INSERT INTO messages (channel_id, root_id, author_kind, author_id, text, mentions, files, invocation_id, final, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`)
      .get(ch.id, rootId, author.kind, author.id, text, JSON.stringify(mentions), JSON.stringify(files), parentInvocation?.id ?? null, input.final ? 1 : 0, now) as { id: number };
    const message = this.message(res.id)!;
    this.emit("message.created", { message });

    const invocations: Invocation[] = [];
    const skipped: Skip[] = [];
    for (const handle of mentions) {
      const agent = this.agentByHandle(handle);
      if (!agent) continue; // a person or an unknown word
      const why = this.refuseInvocation(agent, ch, author, caller, parentDepth);
      if (why) {
        const closed = why.code === "closed";
        skipped.push({ handle, reason: why.reason, ...(closed ? { code: "closed" as const } : {}) });
        if (closed && author.kind === "member") this.noteClosedAgent(agent, ch, caller, rootId);
        continue;
      }
      invocations.push(this.createInvocation(agent, ch, message, author, parentDepth + 1, opts.assigned));
    }
    return { message, invocations, skipped };
  }

  private refuseInvocation(agent: Agent, ch: Channel, author: Author, caller: Member, parentDepth: number): { reason: string; code?: "closed" } | null {
    if (agent.removed_at) return { reason: "агент удалён" };
    if (author.kind === "agent" && author.id === agent.id) return { reason: "агент не вызывает сам себя" };
    if (!ch.agent_ids.includes(agent.id)) return { reason: `агента нет в #${ch.name}: добавить его может только хозяин` };
    if (!this.isActive(agent.owner_id)) return { reason: "хозяин агента отключён" };
    const byOwner = author.kind === "member" && caller.id === agent.owner_id;
    if (agent.policy === "owner" && !byOwner) return { reason: "агент закрыт хозяином для команды", code: "closed" };
    if (!byOwner && !this.guestCalls) return { reason: "вызовы чужих агентов выключены администратором: позовите хозяина агента" };
    if (parentDepth + 1 > MAX_CHAIN_DEPTH) return { reason: `цепочка агентов длиннее ${MAX_CHAIN_DEPTH}` };
    if (byOwner) {
      const n = (
        this.db
          .query(`SELECT COUNT(*) n FROM invocations WHERE agent_id = ? AND created_at > ? AND requested_by_kind = 'member' AND requested_by_id = owner_id`)
          .get(agent.id, this.now() - 3600_000) as { n: number }
      ).n;
      if (n >= OWNER_CALLS_PER_HOUR) return { reason: `лимит ${OWNER_CALLS_PER_HOUR} вызовов в час` };
    } else {
      const n = (
        this.db
          .query(`SELECT COUNT(*) n FROM invocations WHERE agent_id = ? AND created_at > ? AND NOT (requested_by_kind = 'member' AND requested_by_id = owner_id)`)
          .get(agent.id, this.now() - 3600_000) as { n: number }
      ).n;
      if (n >= GUEST_CALLS_PER_HOUR) return { reason: `лимит ${GUEST_CALLS_PER_HOUR} вызовов в час не от хозяина` };
    }
    return null;
  }

  /**
   * A colleague called an agent that answers only its owner: leave a notice where they wrote
   * (top level or the thread) with the way out. One per person and agent per hour, wherever they wrote.
   */
  private noteClosedAgent(agent: Agent, ch: Channel, caller: Member, rootId: number | null) {
    const seen = this.db
      .query(
        `SELECT 1 FROM messages WHERE author_kind = 'app' AND author_id = 'team' AND created_at > ?
         AND json_extract(meta, '$.access.state') = 'closed' AND json_extract(meta, '$.access.agent') = ? AND json_extract(meta, '$.access.requester_id') = ?`,
      )
      .get(this.now() - 3600_000, agent.handle, caller.id);
    if (seen) return;
    const owner = this.member(agent.owner_id);
    this.postAppMessage("team", ch.id, `🔒 Агент ${agent.handle} закрыт хозяином (${owner?.name ?? "?"}) для команды и отвечает только ему. Попросите доступ: хозяин получит уведомление.`, { access: { agent: agent.handle, state: "closed", requester_id: caller.id } }, { rootId });
  }

  /**
   * A colleague asks the owner to open a closed agent. The ask is a channel message that names the
   * owner (so it reaches them); the owner opens the agent from it. One ask per person and agent per hour.
   */
  requestAgentAccess(caller: Member, handle: string, channelName: string, rootId: number | null = null): AccessRequestResult {
    const agent = this.agentByHandle(handle.trim().toLowerCase().replace(/^@/, ""));
    if (!agent || agent.removed_at) throw new RoomError(404, `no agent ${handle}`);
    if (agent.owner_id === caller.id) throw new RoomError(400, "это ваш агент: откройте его сами");
    if (agent.policy === "all") return { message: null, already_open: true, duplicate: false };
    const ch = this.channelByName(channelName);
    if (!ch) throw new RoomError(404, `no channel ${channelName}`);
    if (!ch.agent_ids.includes(agent.id)) throw new RoomError(409, `агента нет в #${ch.name}`);
    if (rootId !== null) {
      const root = this.message(rootId);
      if (!root || root.channel_id !== ch.id) throw new RoomError(400, "root message is not in this channel");
      rootId = root.root_id ?? root.id;
    }
    const owner = this.member(agent.owner_id);
    if (!owner || !this.isActive(owner.id)) throw new RoomError(409, "хозяин агента отключён");
    const prev = this.db.query(`SELECT created_at FROM access_requests WHERE agent_id = ? AND requester_id = ?`).get(agent.id, caller.id) as { created_at: number } | null;
    if (prev && prev.created_at > this.now() - 3600_000) return { message: null, already_open: false, duplicate: true };
    this.db
      .query(`INSERT INTO access_requests (agent_id, requester_id, created_at) VALUES (?, ?, ?) ON CONFLICT(agent_id, requester_id) DO UPDATE SET created_at = excluded.created_at`)
      .run(agent.id, caller.id, this.now());
    const message = this.postAppMessage(
      "team",
      ch.id,
      `@${owner.name}, ${caller.name} просит открыть агента ${agent.handle} для команды: сейчас он отвечает только вам. Это можно сделать одной кнопкой ниже или в «Мои агенты».`,
      { access: { agent: agent.handle, state: "request", requester_id: caller.id } },
      { mentions: [owner.name.toLowerCase()], rootId },
    );
    return { message, already_open: false, duplicate: false };
  }

  private createInvocation(agent: Agent, ch: Channel, message: Message, author: Author, depth: number, assigned = false): Invocation {
    const inv: Invocation = {
      id: id("inv"),
      agent_id: agent.id,
      owner_id: agent.owner_id,
      channel_id: ch.id,
      root_id: message.root_id ?? message.id,
      message_id: message.id,
      requested_by_kind: author.kind,
      requested_by_id: author.id,
      depth,
      status: "queued",
      error: null,
      assigned: assigned ? 1 : 0,
      created_at: this.now(),
      updated_at: this.now(),
    };
    this.db
      .query(
        `INSERT INTO invocations (id, agent_id, owner_id, channel_id, root_id, message_id, requested_by_kind, requested_by_id, depth, status, error, assigned, created_at, updated_at)
         VALUES ($id, $agent_id, $owner_id, $channel_id, $root_id, $message_id, $requested_by_kind, $requested_by_id, $depth, $status, $error, $assigned, $created_at, $updated_at)`,
      )
      .run(inv);
    this.emit("invocation.updated", { invocation: inv });
    return inv;
  }

  message(id: number): Message | null {
    const r = this.db.query(`SELECT * FROM messages WHERE id = ?`).get(id) as MessageRow | null;
    return r ? this.decode(r) : null;
  }
  private decode(r: MessageRow): Message {
    return { ...r, mentions: JSON.parse(r.mentions), files: JSON.parse(r.files), meta: r.meta ? (JSON.parse(r.meta) as MessageMeta) : null };
  }

  /**
   * A message from an integration (a Linear event). It has no mentions, so it
   * never calls an agent or pushes to a person, whatever its text says.
   */
  postAppMessage(app: App, channelId: string, text: string, meta: MessageMeta | null, opts: { rootId?: number | null; mentions?: string[] } = {}): Message {
    if (!this.channel(channelId)) throw new RoomError(404, `no channel ${channelId}`);
    const body = text.trim().slice(0, MAX_TEXT);
    if (!body) throw new RoomError(400, "empty message");
    const r = this.db
      .query(`INSERT INTO messages (channel_id, root_id, author_kind, author_id, text, mentions, files, invocation_id, final, meta, created_at) VALUES (?, ?, 'app', ?, ?, ?, '[]', NULL, 0, ?, ?) RETURNING id`)
      .get(channelId, opts.rootId ?? null, app, body, JSON.stringify(opts.mentions ?? []), meta ? JSON.stringify(meta) : null, this.now()) as { id: number };
    const message = this.message(r.id)!;
    this.emit("message.created", { message });
    return message;
  }

  // ------------------------------------------------------------ integrations

  integrations(): Integrations {
    return {
      linear_routes: this.db.query(`SELECT kind, key, channel_id FROM linear_routes ORDER BY kind, key`).all() as LinearRoute[],
      shared: this.db.query(`SELECT kind, key FROM shared_sources ORDER BY kind, key`).all() as SharedSource[],
      linear_webhook: this.linearWebhook,
    };
  }
  private integrationsChanged() {
    this.emit("integrations.updated", { integrations: this.integrations() });
  }

  /** Team keys are upper case (FE); a project is named by its id or its name (matched case-insensitively). */
  static routeKey(kind: "team" | "project", key: string): string {
    const k = key.trim();
    if (kind === "team") {
      if (!LINEAR_KEY_RE.test(k.toUpperCase())) throw new RoomError(400, "Linear team key: letters and digits, e.g. FE");
      return k.toUpperCase();
    }
    if (!k || k.length > 200) throw new RoomError(400, "project: its Linear id or name");
    return k.toLowerCase();
  }

  /** Admin: events of this Linear team or project go to this channel (one channel per team or project). */
  setLinearRoute(kind: "team" | "project", key: string, channelName: string): LinearRoute {
    if (kind !== "team" && kind !== "project") throw new RoomError(400, "route kind is team or project");
    const ch = this.channelByName(channelName);
    if (!ch) throw new RoomError(404, `no channel ${channelName}`);
    const k = Room.routeKey(kind, key);
    this.db
      .query(`INSERT INTO linear_routes (kind, key, channel_id, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(kind, key) DO UPDATE SET channel_id = excluded.channel_id`)
      .run(kind, k, ch.id, this.now());
    this.integrationsChanged();
    return { kind, key: k, channel_id: ch.id };
  }
  removeLinearRoute(kind: "team" | "project", key: string): boolean {
    const n = this.db.query(`DELETE FROM linear_routes WHERE kind = ? AND key = ?`).run(kind, Room.routeKey(kind, key)).changes;
    if (n) this.integrationsChanged();
    return n > 0;
  }

  /** The channel for a Linear change: a project route wins over a team route. */
  linearChannel(c: { teamKey: string | null; projectId: string | null; projectName: string | null }): Channel | null {
    const q = this.db.query(`SELECT channel_id FROM linear_routes WHERE kind = ? AND key = ?`);
    for (const p of [c.projectId, c.projectName]) {
      const r = p ? (q.get("project", p.toLowerCase()) as { channel_id: string } | null) : null;
      if (r) return this.channel(r.channel_id);
    }
    const t = c.teamKey ? (q.get("team", c.teamKey.toUpperCase()) as { channel_id: string } | null) : null;
    return t ? this.channel(t.channel_id) : null;
  }

  static sharedKey(kind: "github" | "linear", key: string): string {
    const k = key.trim();
    if (kind === "github") {
      if (!GITHUB_SOURCE_RE.test(k.toLowerCase())) throw new RoomError(400, "GitHub source: owner/repo or owner/*");
      return k.toLowerCase();
    }
    if (kind === "linear") {
      if (!LINEAR_KEY_RE.test(k.toUpperCase())) throw new RoomError(400, "Linear team key, e.g. FE");
      return k.toUpperCase();
    }
    throw new RoomError(400, "shared source kind is github or linear");
  }
  /** Admin: content of this repo (or Linear team) may reach an agent in full when a colleague calls it. */
  share(kind: "github" | "linear", key: string): SharedSource {
    const k = Room.sharedKey(kind, key);
    this.db.query(`INSERT OR IGNORE INTO shared_sources (kind, key, created_at) VALUES (?, ?, ?)`).run(kind, k, this.now());
    this.integrationsChanged();
    return { kind, key: k };
  }
  unshare(kind: "github" | "linear", key: string): boolean {
    const n = this.db.query(`DELETE FROM shared_sources WHERE kind = ? AND key = ?`).run(kind, Room.sharedKey(kind, key)).changes;
    if (n) this.integrationsChanged();
    return n > 0;
  }

  /** This webhook delivery was handled already (Linear retries a delivery it thinks failed). */
  deliverySeen(deliveryId: string): boolean {
    return !!this.db.query(`SELECT 1 FROM webhook_deliveries WHERE id = ?`).get(deliveryId.slice(0, 100));
  }
  /** Remember a handled delivery (after it was handled: a failed one may come again). */
  markDelivery(deliveryId: string) {
    const now = this.now();
    this.db.query(`DELETE FROM webhook_deliveries WHERE at < ?`).run(now - 7 * 86400_000);
    this.db.query(`INSERT OR IGNORE INTO webhook_deliveries (id, at) VALUES (?, ?)`).run(deliveryId.slice(0, 100), now);
  }

  /** Channel messages, newest last. `before` pages backwards by id. Includes thread replies when `withReplies`. */
  messages(channel: string, opts: { before?: number; limit?: number; withReplies?: boolean } = {}): Message[] {
    const ch = this.channelByName(channel) ?? this.channel(channel);
    if (!ch) throw new RoomError(404, `no channel ${channel}`);
    const limit = Math.min(Math.max(opts.limit ?? 100, 1), 500);
    const rows = this.db
      .query(`SELECT * FROM messages WHERE channel_id = ? AND id < ? ${opts.withReplies ? "" : "AND root_id IS NULL"} ORDER BY id DESC LIMIT ?`)
      .all(ch.id, opts.before ?? Number.MAX_SAFE_INTEGER, limit) as MessageRow[];
    return rows.reverse().map((r) => this.decode(r));
  }

  /** A thread: the root message and its replies, oldest first. */
  thread(rootId: number): Message[] {
    const root = this.message(rootId);
    if (!root) throw new RoomError(404, `no message ${rootId}`);
    const top = root.root_id ?? root.id;
    const rows = this.db.query(`SELECT * FROM messages WHERE id = ? OR root_id = ? ORDER BY id`).all(top, top) as MessageRow[];
    return rows.map((r) => this.decode(r));
  }

  // ------------------------------------------------------------ invocations

  invocation(id: string): Invocation | null {
    return (this.db.query(`SELECT * FROM invocations WHERE id = ?`).get(id) as Invocation | null) ?? null;
  }

  /** Invocations waiting for this owner's bb (not yet claimed). */
  pendingFor(owner: Member): Invocation[] {
    return this.db.query(`SELECT * FROM invocations WHERE owner_id = ? AND status = 'queued' ORDER BY created_at`).all(owner.id) as Invocation[];
  }

  /** The owner's bb takes an invocation. Only one claim wins; repeats by the owner are idempotent. */
  /**
   * The owner's bb takes a queued invocation. `seat` identifies the bb install;
   * a repeated claim by the same seat (lost response) returns claimed again.
   */
  claimInvocation(owner: Member, invocationId: string, seat: string | null = null, version: string | null = null): { invocation: Invocation; claimed: boolean } {
    const inv = this.invocation(invocationId);
    if (!inv) throw new RoomError(404, `no invocation ${invocationId}`);
    if (inv.owner_id !== owner.id) throw new RoomError(403, "not your agent's invocation");
    // A call not from the owner is handed out only while such calls are on, and only to a plugin that guards it.
    const guest = !(inv.requested_by_kind === "member" && inv.requested_by_id === inv.owner_id);
    if (guest && inv.status === "queued") {
      const why = !this.guestCalls
        ? "вызовы чужих агентов выключены администратором"
        : !version || MIN_GUEST_PLUGIN_VERSION.localeCompare(version, undefined, { numeric: true }) > 0
          ? `у хозяина агента старый плагин team: для чужих вызовов нужен ${MIN_GUEST_PLUGIN_VERSION} или новее`
          : null;
      if (why) return { invocation: this.closeInvocation(inv.id, why), claimed: false };
    }
    const r = this.db.query(`UPDATE invocations SET status = 'delivered', claimed_by = ?, updated_at = ? WHERE id = ? AND status = 'queued'`).run(seat, this.now(), inv.id);
    const fresh = this.invocation(inv.id)!;
    if (r.changes) this.emit("invocation.updated", { invocation: fresh });
    const again = !r.changes && !!seat && fresh.claimed_by === seat && fresh.status === "delivered";
    return { invocation: fresh, claimed: r.changes > 0 || again };
  }

  setInvocationStatus(owner: Member, invocationId: string, status: InvocationStatus, error?: string | null): Invocation {
    const inv = this.invocation(invocationId);
    if (!inv) throw new RoomError(404, `no invocation ${invocationId}`);
    if (inv.owner_id !== owner.id) throw new RoomError(403, "not your agent's invocation");
    if (!["queued", "delivered", "running", "needs_owner", "done", "failed"].includes(status)) throw new RoomError(400, `bad status ${status}`);
    // done and failed are final: a late "running" never reopens a finished call
    if ((inv.status === "done" || inv.status === "failed") && status !== inv.status) return inv;
    this.db.query(`UPDATE invocations SET status = ?, error = ?, updated_at = ? WHERE id = ?`).run(status, error?.slice(0, 2000) ?? null, this.now(), inv.id);
    const fresh = this.invocation(inv.id)!;
    this.emit("invocation.updated", { invocation: fresh });
    if (status === "running") this.startTask(fresh);
    return fresh;
  }

  // ------------------------------------------------------------ tasks

  task(rootId: number): Task | null {
    return (this.db.query(`SELECT * FROM tasks WHERE root_id = ?`).get(rootId) as Task | null) ?? null;
  }
  /** The latest tasks of the room, newest first. */
  tasks(limit = 500): Task[] {
    return this.db.query(`SELECT * FROM tasks ORDER BY updated_at DESC LIMIT ?`).all(limit) as Task[];
  }

  private rootMessage(messageId: number): Message {
    const m = this.message(messageId);
    const root = m?.root_id ? this.message(m.root_id) : m;
    if (!root) throw new RoomError(404, `no message ${messageId}`);
    return root;
  }

  private saveTask(root: Message, patch: Pick<Task, "status" | "assignee_id" | "agent_id" | "updated_by">): Task {
    const now = this.now();
    this.db
      .query(
        `INSERT INTO tasks (root_id, channel_id, status, assignee_id, agent_id, updated_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(root_id) DO UPDATE SET status = excluded.status, assignee_id = excluded.assignee_id, agent_id = excluded.agent_id, updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
      )
      .run(root.id, root.channel_id, patch.status, patch.assignee_id, patch.agent_id, patch.updated_by, now, now);
    const task = this.task(root.id)!;
    this.emit("task.updated", { root_id: root.id, task });
    return task;
  }

  /**
   * A person changes the status of a thread: take (it is mine), start, done, or
   * drop (not a task any more). Taking or starting makes the caller the assignee.
   */
  setTask(caller: Member, messageId: number, action: TaskAction): Task | null {
    const root = this.rootMessage(messageId);
    const prev = this.task(root.id);
    if (action === "drop") {
      if (prev) {
        this.db.query(`DELETE FROM tasks WHERE root_id = ?`).run(root.id);
        this.emit("task.updated", { root_id: root.id, task: null });
      }
      return null;
    }
    if (action === "done") {
      return this.saveTask(root, { status: "done", assignee_id: prev?.assignee_id ?? caller.id, agent_id: prev?.agent_id ?? null, updated_by: caller.id });
    }
    if (action !== "take" && action !== "start") throw new RoomError(400, "task action is take, start, done or drop");
    return this.saveTask(root, { status: action === "take" ? "taken" : "in_progress", assignee_id: caller.id, agent_id: prev?.assignee_id === caller.id ? prev.agent_id : null, updated_by: caller.id });
  }

  /** The assignee's agent started working on a taken task. */
  private startTask(inv: Invocation) {
    const task = this.task(inv.root_id);
    if (!task || task.status !== "taken" || task.assignee_id !== inv.owner_id) return;
    const root = this.message(inv.root_id);
    if (root) this.saveTask(root, { status: "in_progress", assignee_id: task.assignee_id, agent_id: inv.agent_id, updated_by: inv.owner_id });
  }

  /**
   * «Отдать моему агенту»: the owner asks their agent to take the whole thread.
   * It is an ordinary message with a mention, so everybody sees who asked, and
   * the call runs as the owner's own.
   */
  assignAgent(caller: Member, messageId: number, handle: string): { message: Message; invocations: Invocation[]; task: Task } {
    const root = this.rootMessage(messageId);
    const agent = this.ownAgent(caller, handle);
    const ch = this.channel(root.channel_id)!;
    const why = this.refuseInvocation(agent, ch, { kind: "member", id: caller.id }, caller, 0);
    if (why) throw new RoomError(409, why.reason);
    const taken = this.saveTask(root, { status: "taken", assignee_id: caller.id, agent_id: agent.id, updated_by: caller.id });
    const res = this.postMessage(caller, { channel: ch.id, root_id: root.id, text: `@${agent.handle} возьми эту ветку в работу: переписка и файлы выше.` }, { assigned: true });
    return { message: res.message, invocations: res.invocations, task: taken };
  }

  /** Calls of this owner that are taken but not finished. */
  openFor(owner: Member): Invocation[] {
    return this.db.query(`SELECT * FROM invocations WHERE owner_id = ? AND status IN ('delivered', 'running', 'needs_owner') ORDER BY created_at`).all(owner.id) as Invocation[];
  }

  /** The owner of the agent, or a room admin, gives up on a call. */
  cancelInvocation(by: Member, invocationId: string, reason?: string | null): Invocation {
    const inv = this.invocation(invocationId);
    if (!inv) throw new RoomError(404, `no invocation ${invocationId}`);
    if (inv.owner_id !== by.id && !by.is_admin) throw new RoomError(403, "only the agent's owner or an admin can cancel a call");
    return this.closeInvocation(inv.id, reason?.slice(0, 300) || (inv.owner_id === by.id ? "отменено хозяином" : "отменено администратором"));
  }

  /** Close a call as failed with a reason (no-op if it is already finished). */
  closeInvocation(invocationId: string, reason: string): Invocation {
    const inv = this.invocation(invocationId);
    if (!inv) throw new RoomError(404, `no invocation ${invocationId}`);
    if (inv.status === "done" || inv.status === "failed") return inv;
    this.db.query(`UPDATE invocations SET status = 'failed', error = ?, updated_at = ? WHERE id = ?`).run(reason, this.now(), inv.id);
    const fresh = this.invocation(inv.id)!;
    this.emit("invocation.updated", { invocation: fresh });
    return fresh;
  }

  invocationsForRoot(rootId: number): Invocation[] {
    return this.db.query(`SELECT * FROM invocations WHERE root_id = ? ORDER BY created_at`).all(rootId) as Invocation[];
  }

  recentInvocations(limit = 200): Invocation[] {
    return this.db.query(`SELECT * FROM invocations ORDER BY created_at DESC LIMIT ?`).all(limit) as Invocation[];
  }

  // ------------------------------------------------------------ events

  emit(type: string, payload: unknown): RoomEvent {
    const created_at = this.now();
    const r = this.db.query(`INSERT INTO events (type, payload, created_at) VALUES (?, ?, ?) RETURNING id`).get(type, JSON.stringify(payload), created_at) as { id: number };
    const e = { id: r.id, type, payload, created_at };
    try {
      this.onEvent(e);
    } catch {
      // fan-out failures never undo a committed change
    }
    return e;
  }

  lastEventId(): number {
    return ((this.db.query(`SELECT MAX(id) id FROM events`).get() as { id: number | null }).id ?? 0) as number;
  }

  /** Events after `since`, oldest first; `more` tells the client to page again. */
  eventsSince(since: number, limit = 1000): { events: RoomEvent[]; more: boolean } {
    const rows = this.db.query(`SELECT * FROM events WHERE id > ? ORDER BY id LIMIT ?`).all(since, limit + 1) as { id: number; type: string; payload: string; created_at: number }[];
    const more = rows.length > limit;
    return { events: rows.slice(0, limit).map((r) => ({ ...r, payload: JSON.parse(r.payload) })), more };
  }

  /** Daily backup: a consistent copy of the database. */
  backupTo(path: string) {
    this.db.query(`VACUUM INTO ?`).run(path);
  }
}
