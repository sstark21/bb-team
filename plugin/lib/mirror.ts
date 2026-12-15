// The local mirror of the room in the plugin's SQLite: messages, calls and tasks.
// Message ids are numbered per room database, so a mirror filled from one copy
// (instance) must not be mixed with another: the same id means a different message.
import type { RoomClient } from "./client";
import type { Call, Invocation, Message, RoomState, Task } from "./protocol";
import type { Db } from "./runs";

/** Schema migrations of the plugin database (append only). */
export const MIGRATIONS = [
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
  `ALTER TABLE messages ADD COLUMN meta TEXT`,
  `ALTER TABLE local_agents ADD COLUMN extra_projects TEXT`,
  `CREATE TABLE tasks (root_id INTEGER PRIMARY KEY, channel_id TEXT NOT NULL, json TEXT NOT NULL)`,
  `CREATE TABLE calls (root_id INTEGER PRIMARY KEY, channel_id TEXT NOT NULL, json TEXT NOT NULL)`,
];

export const upsertMessage = (db: Db, m: Message) =>
  db
    .prepare(
      `INSERT INTO messages (id, channel_id, root_id, author_kind, author_id, text, mentions, files, invocation_id, meta, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET text = excluded.text, mentions = excluded.mentions, files = excluded.files, meta = excluded.meta`,
    )
    .run(m.id, m.channel_id, m.root_id, m.author_kind, m.author_id, m.text, JSON.stringify(m.mentions), JSON.stringify(m.files), m.invocation_id, m.meta ? JSON.stringify(m.meta) : null, m.created_at);

export const upsertInvocation = (db: Db, i: Invocation) =>
  db
    .prepare(`INSERT INTO invocations (id, root_id, owner_id, status, json, updated_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET status = excluded.status, json = excluded.json, updated_at = excluded.updated_at WHERE excluded.updated_at >= invocations.updated_at`)
    .run(i.id, i.root_id, i.owner_id, i.status, JSON.stringify(i), i.updated_at);

export const upsertTask = (db: Db, t: Task) =>
  db.prepare(`INSERT INTO tasks (root_id, channel_id, json) VALUES (?, ?, ?) ON CONFLICT(root_id) DO UPDATE SET channel_id = excluded.channel_id, json = excluded.json`).run(t.root_id, t.channel_id, JSON.stringify(t));

export const upsertCall = (db: Db, c: Call) =>
  db.prepare(`INSERT INTO calls (root_id, channel_id, json) VALUES (?, ?, ?) ON CONFLICT(root_id) DO UPDATE SET channel_id = excluded.channel_id, json = excluded.json`).run(c.root_id, c.channel_id, JSON.stringify(c));

/**
 * Full reload from REST: the last messages of every channel, calls, tasks.
 * `mirrored` is the room instance the mirror was filled from.
 */
export async function reloadMirror(db: Db, client: Pick<RoomClient, "state" | "messages" | "invocations">, mirrored: string | null | undefined): Promise<{ state: RoomState; wiped: boolean }> {
  const state = await client.state();
  // Another copy of the room database: its message ids collide with the mirrored ones
  // (an upsert would keep the old channel, thread and author under the new text).
  const wiped = !!state.server.instance && state.server.instance !== mirrored;
  if (wiped) {
    db.prepare(`DELETE FROM messages`).run();
    db.prepare(`DELETE FROM invocations`).run();
  }
  for (const ch of state.channels) {
    const { messages } = await client.messages(ch.name, { limit: 500, replies: true });
    messages.forEach((m) => upsertMessage(db, m));
  }
  (await client.invocations()).invocations.forEach((i) => upsertInvocation(db, i));
  db.prepare(`DELETE FROM tasks`).run();
  (state.tasks ?? []).forEach((t) => upsertTask(db, t));
  db.prepare(`DELETE FROM calls`).run();
  (state.calls ?? []).forEach((c) => upsertCall(db, c));
  return { state, wiped };
}
