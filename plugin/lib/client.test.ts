// RoomClient and RoomConnection against a real room server in this process.
import { afterAll, afterEach, beforeAll, expect, jest, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startServer, type RoomServer } from "../../server/src/http";
import { Room } from "../../server/src/room";
import { pullEvents, RoomClient, RoomConnection, RoomHttpError, type Invocation, type RoomEvent } from "./client";

let dir: string;
let room: Room;
let srv: RoomServer;
let kotToken: string;
let vasyaToken: string;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "team-client-"));
  room = new Room(join(dir, "t.sqlite"));
  room.guestCalls = true;
  srv = startServer(room, { port: 0, hostname: "127.0.0.1", dataDir: dir, log: () => {} });
  kotToken = room.addMember("kot").token;
  vasyaToken = room.addMember("vasya").token;
});
afterEach(() => jest.useRealTimers());
afterAll(() => {
  srv.stop();
  room.close();
  rmSync(dir, { recursive: true, force: true });
});
const until = async (cond: () => boolean, ms = 3000) => {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error("timeout");
    await Bun.sleep(20);
  }
};

test("REST: bad token is 401, files round-trip, agents are owner-only", async () => {
  await expect(new RoomClient(srv.url, "tm_nope").me()).rejects.toBeInstanceOf(RoomHttpError);
  const kot = new RoomClient(srv.url, kotToken);
  const vasya = new RoomClient(srv.url, vasyaToken);
  const bytes = new TextEncoder().encode("макет v1");
  const { file } = await vasya.upload(bytes, "макет.txt", "text/plain");
  expect(file.name).toBe("макет.txt");
  expect(new TextDecoder().decode(await kot.download(file.id))).toBe("макет v1");
  await kot.addAgent("kot-dev", "dev");
  await kot.updateAgent("kot-dev", { policy: "all" });
  await expect(vasya.setChannelAgent("general", "kot-dev", true)).rejects.toThrow("only the owner");
  await kot.setChannelAgent("general", "kot-dev", true);
});

test("WebSocket: live events, catch-up after a drop, queued invocations on reconnect, revoke closes", async () => {
  const kotEvents: RoomEvent[] = [];
  const kotInv: Invocation[] = [];
  let cursor = room.lastEventId();
  const handlers = {
    cursor: () => cursor,
    onEvent: (e: RoomEvent) => {
      kotEvents.push(e);
      cursor = e.id;
    },
    onInvocations: (items: Invocation[]) => {
      kotInv.push(...items);
    },
  };
  let kotConn = new RoomConnection(srv.url, kotToken, handlers).start();
  await until(() => kotConn.status.state === "online");
  const vasya = new RoomClient(srv.url, vasyaToken);
  await vasya.post({ channel: "general", text: "привет" });
  await until(() => kotEvents.some((e) => e.type === "message.created"));

  // kot goes offline; vasya writes and calls kot's agent
  kotConn.stop();
  const before = kotEvents.length;
  await vasya.post({ channel: "general", text: "пока тебя не было" });
  const { invocations } = await vasya.post({ channel: "general", text: "@kot-dev посмотри" });
  expect(invocations).toHaveLength(1);

  kotConn = new RoomConnection(srv.url, kotToken, handlers).start();
  await until(() => kotInv.some((i) => i.id === invocations[0]!.id));
  await kotConn.idle();
  const texts = kotEvents.slice(before).filter((e) => e.type === "message.created").map((e) => (e.payload as { message: { text: string } }).message.text);
  expect(texts).toEqual(["пока тебя не было", "@kot-dev посмотри"]);
  // events arrive exactly once and in order
  const ids = kotEvents.map((e) => e.id);
  expect(new Set(ids).size).toBe(ids.length);
  expect([...ids].sort((a, b) => a - b)).toEqual(ids);

  // the owner claims; the agent answers in the same thread
  const kot = new RoomClient(srv.url, kotToken);
  expect((await kot.claim(invocations[0]!.id)).claimed).toBe(true);
  const ans = await kot.post({ channel: "general", text: "готово", as_agent: "kot-dev", invocation_id: invocations[0]!.id });
  expect(ans.message.root_id).toBe(invocations[0]!.root_id);

  // revoke: the live socket is closed and the token is dead
  room.revokeMember("kot");
  await until(() => kotConn.status.state === "offline");
  expect(kotConn.status.error).toContain("revoked");
  await expect(kot.me()).rejects.toThrow("unauthorized");
  kotConn.stop();
});

// An agent may copy `@name` out of its prompt together with the zero-width space after `@`.
test("a mention copied from a prompt is still a mention", async () => {
  const r = await new RoomClient(srv.url, room.addMember("petya").token).post({ channel: "general", text: "готово, @\u200Bvasya" });
  expect(r.message.text).toBe("готово, @vasya");
  expect(r.message.mentions).toContain("vasya");
});

test("a socket that goes silent (half-open, no close frame) is dropped and reopened with the cursor", async () => {
  // Virtual time: the watchdog and the retry backoff do not depend on machine load.
  jest.useFakeTimers();
  class SilentWs {
    static all: SilentWs[] = [];
    onopen: ((ev: unknown) => void) | null = null;
    onmessage: ((ev: { data: unknown }) => void) | null = null;
    onclose: ((ev: { code: number; reason: string }) => void) | null = null;
    onerror: ((ev: unknown) => void) | null = null;
    sent: string[] = [];
    closed = false;
    constructor(_url: string) {
      SilentWs.all.push(this);
      setTimeout(() => this.onopen?.({}), 0);
    }
    send(d: string) {
      this.sent.push(d);
      // answer the first auth only; later silence (the network is gone, nothing is closed)
      if (SilentWs.all[0] === this) setTimeout(() => this.onmessage?.({ data: JSON.stringify({ type: "ready", me: { name: "kot" }, server: { version: "0.6.0", minPluginVersion: "0.6.0" }, last_event_id: 0 }) }), 0);
    }
    close() {
      this.closed = true; // like a real half-open socket: no onclose follows
    }
  }
  const conn = new RoomConnection(
    "http://127.0.0.1:1",
    "tm_x",
    { cursor: () => 7, onEvent: () => {}, onInvocations: () => {}, staleMs: 150, backoffMs: 20 },
    SilentWs as never,
  ).start();
  jest.advanceTimersByTime(0); // onopen, auth, ready
  expect(SilentWs.all.length).toBe(1);
  for (let t = 0; t < 2000 && SilentWs.all.length < 2; t += 10) jest.advanceTimersByTime(10);
  expect(SilentWs.all.length).toBe(2);
  expect(SilentWs.all[0]!.closed).toBe(true);
  expect(JSON.parse(SilentWs.all[1]!.sent[0]!).since).toBe(7);
  conn.stop();
  jest.useRealTimers();
});

test("catch-up reads every page (>500 missed events) and applies each event once, even next to the live queue", async () => {
  const total = 1234;
  const all = Array.from({ length: total }, (_, i) => ({ id: i + 1 }) as unknown as RoomEvent);
  const fake = {
    events: async (since: number, limit = 500) => {
      await Bun.sleep(1); // lets a live handler interleave
      const events = all.filter((e) => e.id > since).slice(0, limit);
      return { events, more: all.some((e) => e.id > since + events.length), last_event_id: total };
    },
  };
  let cursor = 0;
  const applied: number[] = [];
  // like applyEvent: skip what the cursor has passed, then advance it
  const apply = async (e: RoomEvent) => {
    if (e.id <= cursor) return;
    applied.push(e.id);
    await Bun.sleep(0);
    cursor = e.id;
  };
  // a connection whose queue also delivers live events 1..700 while catch-up runs
  const conn = new RoomConnection("http://127.0.0.1:1", "tm_x", { cursor: () => cursor, onEvent: apply, onInvocations: () => {} }, class {} as never);
  const live = conn.run(async () => {
    for (const e of all.slice(0, 700)) await apply(e);
  });
  const caught = conn.run(() => pullEvents(fake, () => cursor, apply, 500));
  await Promise.all([live, caught]);
  expect(cursor).toBe(total);
  expect(applied).toEqual(all.map((e) => e.id)); // each once, in order, cursor never moved back
});
