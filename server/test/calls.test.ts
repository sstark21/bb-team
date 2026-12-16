// Calls: rooms, JaaS tokens, presence reported by the call page, history.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { generateKeyPairSync, verify } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Calls, EMPTY_CALL_MS, jaasFromEnv, MAX_CALL_MS, PRESENCE_TTL_MS } from "../src/calls";
import { startServer } from "../src/http";
import { Room, type Member } from "../src/room";

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const env = {
  JAAS_APP_ID: "vpaas-magic-cookie-abc123",
  JAAS_KEY_ID: "k1",
  JAAS_PRIVATE_KEY_B64: Buffer.from(privateKey.export({ type: "pkcs8", format: "pem" })).toString("base64"),
};
let dir: string, room: Room, now: number, anna: Member, annaToken: string, boris: Member;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "team-calls-"));
  room = new Room(join(dir, "t.sqlite"));
  now = 1_800_000_000_000;
  room.now = () => now;
  ({ member: anna, token: annaToken } = room.addMember("anna"));
  boris = room.addMember("boris").member;
});
afterEach(() => {
  room.close();
  rmSync(dir, { recursive: true, force: true });
});

const jaas = () => new Calls(room, jaasFromEnv(env));
function fragment(calls: Calls, m: Member, id: string) {
  const r = calls.join(m, id) as { path: string };
  expect(r.path).toStartWith("/api/call/page#");
  return JSON.parse(Buffer.from(r.path.split("#")[1]!, "base64url").toString()) as { appId: string; room: string; jwt: string; ticket: string };
}
const events = () => room.eventsSince(0).events.filter((e) => e.type === "call.updated").length;

test("without keys a call is a meet.jit.si link in the channel, a new room every time", () => {
  const calls = new Calls(room, null);
  const a = calls.start(anna, "general");
  expect(a.call.url).toMatch(/^https:\/\/meet\.jit\.si\/bb-[\w-]{24}$/);
  expect(a.message.text).toContain(a.call.url!);
  expect(a.call.root_id).toBe(a.message.id);
  expect(calls.join(boris, a.call.id)).toEqual({ url: a.call.url! });
  expect(calls.start(boris, "general").call.url).not.toBe(a.call.url);
});

test("a repeated start within seconds returns the same call", () => {
  const calls = new Calls(room, null);
  const a = calls.start(anna, "general");
  now += 5_000;
  expect(calls.start(anna, "general").call.id).toBe(a.call.id);
  now += 60_000;
  expect(calls.start(anna, "general").call.id).not.toBe(a.call.id);
});

test("env: none is off, partial or broken is an error", () => {
  expect(jaasFromEnv({})).toBeNull();
  expect(() => jaasFromEnv({ JAAS_APP_ID: env.JAAS_APP_ID })).toThrow();
  expect(() => jaasFromEnv({ ...env, JAAS_PRIVATE_KEY_B64: "bm90IGEga2V5" })).toThrow();
  expect(() => jaasFromEnv({ ...env, JAAS_APP_ID: "evil/../x" })).toThrow();
});

test("join signs a JWT for this room and this member, and the room name is not in the message", () => {
  const calls = jaas();
  const { call, message } = calls.start(anna, "general");
  const d = fragment(calls, boris, call.id);
  expect(call.url).toBeNull();
  expect(message.text).not.toContain(d.room);
  const [h, b, s] = d.jwt.split(".") as [string, string, string];
  expect(verify("RSA-SHA256", Buffer.from(`${h}.${b}`), publicKey, Buffer.from(s, "base64url"))).toBe(true);
  expect(JSON.parse(Buffer.from(h, "base64url").toString()).kid).toBe("vpaas-magic-cookie-abc123/k1");
  const claims = JSON.parse(Buffer.from(b, "base64url").toString());
  expect(claims).toMatchObject({ aud: "jitsi", iss: "chat", sub: env.JAAS_APP_ID, room: d.room, context: { user: { id: boris.id, name: "boris" } } });
});

test("presence: who is in the call and who was; heartbeats add no events", () => {
  const calls = jaas();
  const { call } = calls.start(anna, "general");
  const a = fragment(calls, anna, call.id).ticket;
  const b = fragment(calls, boris, call.id).ticket;
  calls.presence(a, "in");
  calls.presence(b, "in");
  const n = events();
  now += 20_000;
  calls.presence(a, "in");
  expect(events()).toBe(n);
  calls.presence(b, "out");
  expect(calls.list()[0]).toMatchObject({ active: [anna.id], ended_at: null });
  expect(calls.list()[0]!.participants.sort()).toEqual([anna.id, boris.id].sort());
});

test("a silent page leaves after the TTL, an empty call ends later, history stays", () => {
  const calls = jaas();
  const { call } = calls.start(anna, "general");
  calls.presence(fragment(calls, anna, call.id).ticket, "in");
  now += PRESENCE_TTL_MS + 1;
  calls.sweep();
  expect(calls.list()[0]).toMatchObject({ active: [], ended_at: null });
  now += EMPTY_CALL_MS;
  calls.sweep();
  expect(calls.list()[0]).toMatchObject({ active: [], participants: [anna.id], ended_at: now });
});

test("a call nobody joined waits for people; one nobody ended is closed after 12 h", () => {
  const calls = jaas();
  calls.start(anna, "general");
  now += EMPTY_CALL_MS * 2;
  calls.sweep();
  expect(calls.list()[0]!.ended_at).toBeNull();
  now += MAX_CALL_MS;
  calls.sweep();
  expect(calls.list()[0]!.ended_at).toBe(now);
});

test("tickets: forged, moved to another member, expired or of a revoked member are refused", () => {
  const calls = jaas();
  const { call } = calls.start(anna, "general");
  const t = fragment(calls, boris, call.id).ticket;
  expect(() => calls.presence(null, "in")).toThrow("unauthorized");
  expect(() => calls.presence(t.replace(boris.id, anna.id), "in")).toThrow("unauthorized");
  room.revokeMember("boris");
  expect(() => calls.presence(t, "in")).toThrow("unauthorized");
  const a = fragment(calls, anna, call.id).ticket;
  now += MAX_CALL_MS + 1000;
  expect(() => calls.presence(a, "in")).toThrow("unauthorized");
});

test("a call longer than the JWT stays alive while its page reports", () => {
  const calls = jaas();
  const { call } = calls.start(anna, "general");
  const t = fragment(calls, anna, call.id).ticket;
  for (let i = 0; i < 4 * 180; i++) {
    calls.presence(t, "in");
    now += 20_000;
    calls.sweep();
  }
  expect(calls.list()[0]).toMatchObject({ active: [anna.id], ended_at: null });
});

test("a bad ticket is refused without reading the database", () => {
  const calls = jaas();
  const query = room.db.query;
  room.db.query = (() => {
    throw new Error("database was read");
  }) as never;
  try {
    expect(() => calls.presence("call_1.m_1.9999999999.forged", "in")).toThrow("unauthorized");
  } finally {
    room.db.query = query;
  }
});

test("an ended call takes no joins and no presence", () => {
  const calls = jaas();
  const { call } = calls.start(anna, "general");
  const t = fragment(calls, anna, call.id).ticket;
  expect(calls.end(call.id).ended_at).toBe(now);
  expect(() => calls.join(anna, call.id)).toThrow("завершён");
  expect(() => calls.presence(t, "in")).toThrow("завершён");
});

test("http: start and join need a member token, the page and presence do not", async () => {
  const srv = startServer(room, { port: 0, hostname: "127.0.0.1", dataDir: dir, log: () => {}, jaas: jaasFromEnv(env) });
  const post = (path: string, token: string | null, body: unknown = {}) =>
    fetch(srv.url + path, { method: "POST", headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });
  try {
    expect((await post("/api/calls", null, { channel: "general" })).status).toBe(401);
    const started = (await (await post("/api/calls", annaToken, { channel: "general" })).json()) as { call: { id: string } };
    expect((await post(`/api/calls/${started.call.id}/join`, null)).status).toBe(401);
    const { path } = (await (await post(`/api/calls/${started.call.id}/join`, annaToken)).json()) as { path: string };
    const page = await fetch(srv.url + path);
    expect(page.status).toBe(200);
    expect(page.headers.get("content-security-policy")).toContain("script-src 'unsafe-inline' https://8x8.vc");
    const { ticket } = JSON.parse(Buffer.from(path.split("#")[1]!, "base64url").toString()) as { ticket: string };
    expect((await post("/api/call/presence", annaToken, { state: "in" })).status).toBe(401);
    expect((await post("/api/call/presence", ticket, { state: "in" })).status).toBe(200);
    // no content-length (chunked): refused before the body is read
    const chunked = new ReadableStream({ start: (c) => (c.enqueue(new TextEncoder().encode('{"state":"in"}')), c.close()) });
    expect((await fetch(srv.url + "/api/call/presence", { method: "POST", body: chunked, duplex: "half" } as RequestInit)).status).toBe(411);
    // the ticket is not a member token
    expect((await fetch(srv.url + "/api/state", { headers: { authorization: `Bearer ${ticket}` } })).status).toBe(401);
    const st = (await (await fetch(srv.url + "/api/state", { headers: { authorization: `Bearer ${annaToken}` } })).json()) as { calls: { active: string[] }[] };
    expect(st.calls[0]!.active).toEqual([anna.id]);
  } finally {
    srv.stop();
  }
});
