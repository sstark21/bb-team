// Calls: rooms, LiveKit join tokens, presence from LiveKit (webhook and reconcile), history.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { callSchema } from "../../plugin/lib/protocol";
import { frameAncestorsFromEnv } from "../src/call-page";
import { Calls, EMPTY_CALL_MS, livekitFromEnv, MAX_CALL_MS, NOBODY_JOINED_MS, signHs256, TOKEN_TTL_S, verifyHs256 } from "../src/calls";
import { startServer } from "../src/http";
import { Room, type Member } from "../src/room";

const env = { LIVEKIT_URL: "wss://rtc.example.com", LIVEKIT_API_KEY: "APIteam1", LIVEKIT_API_SECRET: "s".repeat(40), LIVEKIT_API_URL: "http://livekit:7880" };
const lk = livekitFromEnv(env)!;

let dir: string, room: Room, now: number, anna: Member, annaToken: string, boris: Member;
/** Calls to the LiveKit API the server made: method and body. */
let api: { method: string; body: Record<string, unknown>; auth: string }[];
/** What ListParticipants answers: identities, 404 (no room) or an error. */
let inRoom: string[] | 404 | "down";
const fakeFetch = async (url: string, init: RequestInit) => {
  const method = url.split("/").pop()!;
  api.push({ method, body: JSON.parse(String(init.body)), auth: String((init.headers as Record<string, string>).authorization) });
  if (method === "ListParticipants") {
    if (inRoom === "down") throw new Error("connect ECONNREFUSED");
    if (inRoom === 404) return new Response(JSON.stringify({ code: "not_found" }), { status: 404 });
    return Response.json({ participants: inRoom.map((identity) => ({ identity, sid: `PA_${identity}` })) });
  }
  return Response.json({});
};
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "team-calls-"));
  room = new Room(join(dir, "t.sqlite"));
  now = 1_800_000_000_000;
  room.now = () => now;
  ({ member: anna, token: annaToken } = room.addMember("anna"));
  boris = room.addMember("boris").member;
  api = [];
  inRoom = [];
});
afterEach(() => {
  room.close();
  rmSync(dir, { recursive: true, force: true });
});

const livekit = () => new Calls(room, lk, { fetch: fakeFetch, log: () => {} });
function fragment(calls: Calls, m: Member, id: string) {
  const r = calls.join(m, id) as { path: string };
  expect(r.path).toStartWith("/api/call/page#");
  return JSON.parse(Buffer.from(r.path.split("#")[1]!, "base64url").toString()) as { url: string; token: string };
}
const roomOf = (callId: string) => (room.db.query(`SELECT room FROM calls WHERE id = ?`).get(callId) as { room: string }).room;
/** A webhook as LiveKit signs it: a JWT of the API key with the sha256 of the body. */
function hook(event: string, roomName: string, identity?: string, sid = `PA_${identity}`, opts: { secret?: string; key?: string; exp?: number } = {}) {
  const body = JSON.stringify({ event, room: { name: roomName, sid: "RM_1" }, ...(identity ? { participant: { identity, sid } } : {}), id: "EV_1", createdAt: String(Math.floor(now / 1000)) });
  const iat = Math.floor(now / 1000);
  const sha256 = createHash("sha256").update(body).digest("base64");
  const auth = signHs256(opts.secret ?? lk.secret, { iss: opts.key ?? lk.key, nbf: iat, exp: opts.exp ?? iat + 300, sha256 });
  return { auth, body };
}
const send = (calls: Calls, h: { auth: string; body: string }) => calls.hook(h.auth, h.body);
const events = () => room.eventsSince(0).events.filter((e) => e.type === "call.updated").length;
const flush = () => new Promise((r) => setTimeout(r, 0));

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

test("env: none is off, partial or broken is an error, the API defaults to the same host", () => {
  expect(livekitFromEnv({})).toBeNull();
  expect(() => livekitFromEnv({ LIVEKIT_URL: env.LIVEKIT_URL })).toThrow();
  expect(() => livekitFromEnv({ ...env, LIVEKIT_API_SECRET: "short" })).toThrow("32");
  expect(() => livekitFromEnv({ ...env, LIVEKIT_URL: "ws://rtc.example.com" })).toThrow("wss");
  expect(() => livekitFromEnv({ ...env, LIVEKIT_URL: "wss://rtc.example.com/x?y" })).toThrow("origin");
  expect(() => livekitFromEnv({ ...env, LIVEKIT_API_KEY: "a b" })).toThrow();
  expect(livekitFromEnv({ ...env, LIVEKIT_URL: "ws://127.0.0.1:7880", LIVEKIT_API_URL: "" })).toMatchObject({ url: "ws://127.0.0.1:7880", apiUrl: "http://127.0.0.1:7880" });
  expect(livekitFromEnv({ ...env, LIVEKIT_API_URL: undefined })!.apiUrl).toBe("https://rtc.example.com");
});

test("join: a token for this room and this member only, signed with our secret, short-lived, no admin rights", () => {
  const calls = livekit();
  const { call, message } = calls.start(anna, "general");
  const d = fragment(calls, boris, call.id);
  expect(call.url).toBeNull();
  expect(d.url).toBe("wss://rtc.example.com");
  expect(message.text).not.toContain(roomOf(call.id));
  expect(verifyHs256("x".repeat(40), d.token)).toBeNull();
  const c = verifyHs256(lk.secret, d.token)!;
  expect(c).toMatchObject({ iss: lk.key, sub: boris.id, name: "boris", exp: Math.floor(now / 1000) + TOKEN_TTL_S });
  expect(c.video).toEqual({ room: roomOf(call.id), roomJoin: true, canSubscribe: true, canPublish: true, canPublishSources: ["camera", "microphone"], canPublishData: false, canUpdateOwnMetadata: false });
  // another call is another room: the token of one does not name the other
  const other = calls.start(boris, "general").call;
  expect((verifyHs256(lk.secret, fragment(calls, boris, other.id).token)!.video as { room: string }).room).not.toBe(roomOf(call.id));
});

test("the wire keeps provider jaas for an embedded call: plugins 0.8–0.10 parse it and open the page", () => {
  const calls = livekit();
  const { call } = calls.start(anna, "general");
  expect(call.provider).toBe("jaas");
  expect(callSchema.parse(calls.list()[0])).toMatchObject({ provider: "jaas", url: null });
  expect(room.db.query(`SELECT provider, backend FROM calls`).get()).toEqual({ provider: "jaas", backend: "livekit" });
});

test("rollback to server 0.7: its way of reading calls still gives every plugin a state it can parse", () => {
  const calls = livekit();
  calls.start(anna, "general");
  calls.end(calls.start(boris, "general").call.id);
  now += 20_000;
  new Calls(room, null).start(anna, "general"); // and a meet.jit.si one
  // server 0.7 (origin/main calls.ts: view) sends the stored provider as it is
  const rows = room.db.query(`SELECT * FROM calls`).all() as { id: string; channel_id: string; root_id: number; provider: string; room: string; started_by: string; started_at: number; ended_at: number | null }[];
  const old = rows.map((r) => ({ id: r.id, channel_id: r.channel_id, root_id: r.root_id, provider: r.provider, url: r.provider === "meet" ? `https://meet.jit.si/${r.room}` : null, started_by: r.started_by, started_at: r.started_at, ended_at: r.ended_at, active: [], participants: [] }));
  expect(old).toHaveLength(3);
  for (const c of old) expect(callSchema.safeParse(c).success).toBe(true);
});

test("the backend column is added to a database of server 0.7, its calls stay readable", () => {
  room.db.exec(`CREATE TABLE calls (id TEXT PRIMARY KEY, channel_id TEXT NOT NULL, root_id INTEGER NOT NULL UNIQUE, provider TEXT NOT NULL, room TEXT NOT NULL, started_by TEXT NOT NULL, started_at INTEGER NOT NULL, ended_at INTEGER)`);
  const { message } = room.postMessage(anna, { channel: room.channelByName("general")!.id, text: "📞 old" });
  room.db.query(`INSERT INTO calls VALUES ('call_old', ?, ?, 'meet', 'bb-old', ?, ?, NULL)`).run(room.channelByName("general")!.id, message.id, anna.id, now);
  const calls = livekit();
  expect(calls.list()[0]).toMatchObject({ id: "call_old", provider: "meet", url: "https://meet.jit.si/bb-old" });
  livekit(); // a second start adds nothing
  expect((room.db.query(`PRAGMA table_info(calls)`).all() as { name: string }[]).filter((c) => c.name === "backend")).toHaveLength(1);
});

test("webhook: joins and leaves from LiveKit are who is in the call; repeats add no events", () => {
  const calls = livekit();
  const { call } = calls.start(anna, "general");
  const r = roomOf(call.id);
  send(calls, hook("participant_joined", r, anna.id));
  send(calls, hook("participant_joined", r, boris.id));
  const n = events();
  send(calls, hook("participant_joined", r, anna.id));
  expect(events()).toBe(n);
  send(calls, hook("participant_left", r, boris.id));
  expect(calls.list()[0]).toMatchObject({ active: [anna.id], ended_at: null });
  expect(calls.list()[0]!.participants.sort()).toEqual([anna.id, boris.id].sort());
  send(calls, hook("room_finished", r));
  expect(calls.list()[0]!.active).toEqual([]);
});

test("webhook: a leave of an older session (bb window → browser) does not take the person out", () => {
  const calls = livekit();
  const { call } = calls.start(anna, "general");
  const r = roomOf(call.id);
  send(calls, hook("participant_joined", r, anna.id, "PA_window"));
  send(calls, hook("participant_joined", r, anna.id, "PA_browser"));
  send(calls, hook("participant_left", r, anna.id, "PA_window"));
  expect(calls.list()[0]!.active).toEqual([anna.id]);
  send(calls, hook("participant_left", r, anna.id, "PA_browser"));
  expect(calls.list()[0]!.active).toEqual([]);
});

test("webhook: forged, re-signed with another key, tampered, expired or without keys is refused", () => {
  const calls = livekit();
  const { call } = calls.start(anna, "general");
  const r = roomOf(call.id);
  const good = hook("participant_joined", r, anna.id);
  expect(() => calls.hook(null, good.body)).toThrow("unauthorized");
  expect(() => send(calls, hook("participant_joined", r, anna.id, undefined, { secret: "y".repeat(40) }))).toThrow("unauthorized");
  expect(() => send(calls, hook("participant_joined", r, anna.id, undefined, { key: "APIother" }))).toThrow("unauthorized");
  expect(() => calls.hook(good.auth, good.body.replace(anna.id, boris.id))).toThrow("unauthorized");
  expect(() => send(calls, hook("participant_joined", r, anna.id, undefined, { exp: Math.floor(now / 1000) - 120 }))).toThrow("unauthorized");
  expect(() => new Calls(room, null).hook(good.auth, good.body)).toThrow("not found");
  expect(calls.list()[0]!.participants).toEqual([]);
  send(calls, good);
  expect(calls.list()[0]!.active).toEqual([anna.id]);
});

test("webhook: a revoked member who still had a token is removed from the room, not shown", async () => {
  const calls = livekit();
  const { call } = calls.start(anna, "general");
  room.revokeMember("boris");
  send(calls, hook("participant_joined", roomOf(call.id), boris.id));
  await flush();
  expect(calls.list()[0]!.participants).toEqual([]);
  expect(api).toMatchObject([{ method: "RemoveParticipant", body: { room: roomOf(call.id), identity: boris.id } }]);
  // the API token is an admin of this one room only
  expect((verifyHs256(lk.secret, api[0]!.auth.slice(7))!.video as object)).toEqual({ roomAdmin: true, room: roomOf(call.id) });
});

test("end closes the LiveKit room for everybody; a tab that rejoins an ended call is closed again", async () => {
  const calls = livekit();
  const { call } = calls.start(anna, "general");
  send(calls, hook("participant_joined", roomOf(call.id), anna.id));
  expect(calls.end(call.id)).toMatchObject({ ended_at: now, active: [] });
  await flush();
  expect(api.map((a) => [a.method, a.body.room])).toEqual([["DeleteRoom", roomOf(call.id)]]);
  expect(() => calls.join(anna, call.id)).toThrow("завершён");
  send(calls, hook("participant_joined", roomOf(call.id), anna.id));
  await flush();
  expect(api.map((a) => a.method)).toEqual(["DeleteRoom", "DeleteRoom"]);
  expect(calls.list()[0]!.active).toEqual([]);
});

test("reconcile: LiveKit's list wins over lost webhooks; no room is nobody; LiveKit down changes nothing", async () => {
  const calls = livekit();
  const { call } = calls.start(anna, "general");
  inRoom = [anna.id, boris.id]; // both joined, no webhook arrived
  await calls.reconcile();
  expect(calls.list()[0]!.active.sort()).toEqual([anna.id, boris.id].sort());
  inRoom = "down";
  await calls.reconcile();
  expect(calls.list()[0]!.active).toHaveLength(2);
  inRoom = [anna.id]; // boris left, the webhook was lost
  await calls.reconcile();
  expect(calls.list()[0]!.active).toEqual([anna.id]);
  room.revokeMember("anna");
  await calls.reconcile();
  await flush();
  expect(calls.list()[0]!.active).toEqual([]);
  expect(api.filter((a) => a.method === "RemoveParticipant").map((a) => a.body.identity)).toEqual([anna.id]);
  inRoom = 404;
  await calls.reconcile();
  expect(calls.list()[0]).toMatchObject({ active: [], ended_at: null, id: call.id });
});

test("a LiveKit call nobody joined closes after an hour; a meet.jit.si link waits 12 h (the chat cannot know)", () => {
  const lkCall = livekit().start(anna, "general").call;
  const meet = new Calls(room, null).start(boris, "general").call;
  const calls = livekit();
  now += NOBODY_JOINED_MS - 1;
  calls.sweep();
  expect(calls.list().every((c) => c.ended_at === null)).toBe(true);
  now += 2;
  calls.sweep();
  expect(calls.list().find((c) => c.id === lkCall.id)!.ended_at).toBe(now);
  expect(calls.list().find((c) => c.id === meet.id)!.ended_at).toBeNull();
});

test("an empty call ends EMPTY_CALL_MS after the last one left; one in use runs up to 12 h", () => {
  const calls = livekit();
  const a = calls.start(anna, "general").call;
  const b = calls.start(boris, "general").call;
  send(calls, hook("participant_joined", roomOf(b.id), boris.id));
  send(calls, hook("participant_joined", roomOf(a.id), anna.id));
  now += 60_000;
  send(calls, hook("participant_left", roomOf(a.id), anna.id));
  now += EMPTY_CALL_MS - 1;
  calls.sweep();
  expect(calls.list().every((c) => c.ended_at === null)).toBe(true);
  now += 2;
  calls.sweep();
  expect(calls.list().find((c) => c.id === a.id)!.ended_at).toBe(now);
  expect(calls.list().find((c) => c.id === b.id)!.ended_at).toBeNull();
  now += MAX_CALL_MS;
  calls.sweep();
  expect(calls.list().find((c) => c.id === b.id)!.ended_at).toBe(now);
});

test("an open JaaS call of server 0.7 is refused and closed: that support is gone", () => {
  const calls = livekit();
  const { call } = calls.start(anna, "general");
  room.db.query(`UPDATE calls SET backend = NULL`).run(); // as server 0.7 stored a JaaS call
  expect(() => calls.join(anna, call.id)).toThrow("JaaS");
  calls.sweep();
  expect(calls.list()[0]!.ended_at).toBe(now);
});

test("http: start and join need a member token; the page, its script and the webhook do not", async () => {
  const srv = startServer(room, { port: 0, hostname: "127.0.0.1", dataDir: dir, log: () => {}, livekit: lk, fetch: fakeFetch, callFrameAncestors: ["https://bb.example.com"] });
  const post = (path: string, token: string | null, body: unknown = {}) =>
    fetch(srv.url + path, { method: "POST", headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });
  try {
    expect((await post("/api/calls", null, { channel: "general" })).status).toBe(401);
    const started = (await (await post("/api/calls", annaToken, { channel: "general" })).json()) as { call: { id: string } };
    expect((await post(`/api/calls/${started.call.id}/join`, null)).status).toBe(401);
    const { path } = (await (await post(`/api/calls/${started.call.id}/join`, annaToken)).json()) as { path: string };
    const page = await fetch(srv.url + path);
    expect(page.status).toBe(200);
    const csp = page.headers.get("content-security-policy")!;
    expect(csp).toContain("script-src 'self';");
    expect(csp).toContain("connect-src 'self' wss://rtc.example.com https://rtc.example.com;");
    expect(csp).not.toContain("unsafe");
    expect(csp).toContain("frame-ancestors 'self' http://127.0.0.1:* http://localhost:* https://bb.example.com");
    const html = await page.text();
    expect(html).not.toMatch(/<script>|<style>|https?:\/\//);
    const js = await fetch(srv.url + "/api/call/page.js");
    expect(js.status).toBe(200);
    expect(js.headers.get("content-type")).toContain("javascript");
    expect((await js.text()).length).toBeGreaterThan(100_000); // livekit-client is inside
    expect((await fetch(srv.url + "/api/call/page.css")).status).toBe(200);

    const { token } = JSON.parse(Buffer.from(path.split("#")[1]!, "base64url").toString()) as { token: string };
    // the LiveKit token is not a member token
    expect((await fetch(srv.url + "/api/state", { headers: { authorization: `Bearer ${token}` } })).status).toBe(401);
    const h = hook("participant_joined", roomOf(started.call.id), anna.id);
    const hookPost = (auth: string, body: BodyInit, extra: RequestInit = {}) => fetch(srv.url + "/api/hooks/livekit", { method: "POST", headers: { authorization: auth, "content-type": "application/webhook+json" }, body, ...extra });
    expect((await hookPost(token, h.body)).status).toBe(401);
    // through Cloudflare (the tunnel) the webhook does not exist, even correctly signed
    expect((await hookPost(h.auth, h.body, { headers: { authorization: h.auth, "cf-connecting-ip": "203.0.113.5" } })).status).toBe(404);
    // no content-length (chunked): refused before the body is read
    const chunked = new ReadableStream({ start: (c) => (c.enqueue(new TextEncoder().encode(h.body)), c.close()) });
    expect((await hookPost(h.auth, chunked, { duplex: "half" } as RequestInit)).status).toBe(411);
    expect((await hookPost(h.auth, h.body)).status).toBe(200);
    const st = (await (await fetch(srv.url + "/api/state", { headers: { authorization: `Bearer ${annaToken}` } })).json()) as { calls: { active: string[] }[] };
    expect(st.calls[0]!.active).toEqual([anna.id]);
    // the presence route of JaaS pages is gone
    expect((await post("/api/call/presence", token, { state: "in" })).status).toBe(401);
  } finally {
    srv.stop();
  }
});

test("http: without LiveKit keys there is no call page and no webhook", async () => {
  const srv = startServer(room, { port: 0, hostname: "127.0.0.1", dataDir: dir, log: () => {} });
  try {
    expect((await fetch(srv.url + "/api/call/page")).status).toBe(404);
    expect((await fetch(srv.url + "/api/call/page.js")).status).toBe(404);
    const h = hook("participant_joined", "bb-x", anna.id);
    expect((await fetch(srv.url + "/api/hooks/livekit", { method: "POST", headers: { authorization: h.auth }, body: h.body })).status).toBe(404);
  } finally {
    srv.stop();
  }
});

test("TEAM_CALL_FRAME_ANCESTORS: origins only", () => {
  expect(frameAncestorsFromEnv(undefined)).toEqual([]);
  expect(frameAncestorsFromEnv(" https://bb.example.com, http://mac.tail1234.ts.net:38886 ")).toEqual(["https://bb.example.com", "http://mac.tail1234.ts.net:38886"]);
  expect(() => frameAncestorsFromEnv("*")).toThrow();
  expect(() => frameAncestorsFromEnv("https://x.com/path")).toThrow();
  expect(() => frameAncestorsFromEnv("https://x.com; script-src *")).toThrow();
});
