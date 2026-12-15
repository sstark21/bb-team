import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startServer, type RoomServer } from "../../server/src/http";
import { Room } from "../../server/src/room";
import { RoomClient } from "./client";
import { MIGRATIONS, reloadMirror } from "./mirror";
import type { Db } from "./runs";

let dir: string;
let db: Database;
const rooms: { room: Room; srv: RoomServer }[] = [];

/** A room server with its own database (its own instance id) and a member "kot". */
function openRoom(name: string) {
  const room = new Room(join(dir, `${name}.sqlite`));
  const srv = startServer(room, { port: 0, hostname: "127.0.0.1", dataDir: join(dir, name), log: () => {} });
  rooms.push({ room, srv });
  const kot = room.addMember("kot");
  return { room, client: new RoomClient(srv.url, kot.token) };
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "team-mirror-"));
  db = new Database(":memory:");
  for (const sql of MIGRATIONS) db.exec(sql);
});
afterEach(() => {
  for (const { room, srv } of rooms.splice(0)) {
    srv.stop();
    room.close();
  }
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

const general = (channelId: string) =>
  db.prepare(`SELECT id, text, root_id FROM messages WHERE channel_id = ? ORDER BY id`).all(channelId) as { id: number; text: string; root_id: number | null }[];

test("a room database replaced by another copy: the mirror shows the new copy's messages in their channel", async () => {
  // the mirror was filled from the old copy: a thread with replies, message ids 1..3
  const old = openRoom("old");
  const root = (await old.client.post({ channel: "general", text: "old root" })).message;
  await old.client.post({ channel: "general", text: "old reply 1", root_id: root.id });
  await old.client.post({ channel: "general", text: "old reply 2", root_id: root.id });
  const first = await reloadMirror(db as unknown as Db, old.client, null);

  // the room now runs on a new database: same message ids, other channel id
  const fresh = openRoom("fresh");
  await fresh.client.post({ channel: "general", text: "new 1" });
  await fresh.client.post({ channel: "general", text: "new 2" });
  await fresh.client.post({ channel: "general", text: "new 3" });
  const { state, wiped } = await reloadMirror(db as unknown as Db, fresh.client, first.state.server.instance);
  expect(state.server.instance).not.toBe(first.state.server.instance);
  expect(wiped).toBe(true);

  const ch = state.channels.find((c) => c.name === "general")!;
  expect(general(ch.id)).toEqual([
    { id: 1, text: "new 1", root_id: null },
    { id: 2, text: "new 2", root_id: null },
    { id: 3, text: "new 3", root_id: null },
  ]);
  // nothing of the old copy is left to mix with new ids
  expect((db.prepare(`SELECT COUNT(*) n FROM messages`).get() as { n: number }).n).toBe(3);
});

test("the same room copy: a full reload keeps older messages of the mirror", async () => {
  const r = openRoom("same");
  await r.client.post({ channel: "general", text: "one" });
  const first = await reloadMirror(db as unknown as Db, r.client, null);
  // an older message the server no longer returns in the last 500 stays in the mirror
  db.prepare(`INSERT INTO messages (id, channel_id, root_id, author_kind, author_id, text, mentions, files, invocation_id, created_at) VALUES (0, 'x', NULL, 'member', 'm', 'kept', '[]', '[]', NULL, 1)`).run();
  const again = await reloadMirror(db as unknown as Db, r.client, first.state.server.instance);
  expect(again.wiped).toBe(false);
  expect((db.prepare(`SELECT text FROM messages WHERE id = 0`).get() as { text: string }).text).toBe("kept");
});
