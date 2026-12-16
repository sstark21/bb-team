// Calls in a channel: a room per call, who is in it and the history.
//
// - Without LiveKit keys a call is a link to a new room on meet.jit.si; the room
//   cannot know who joined, a person ends the call with a button.
// - With LiveKit keys (LIVEKIT_*) a member joins through /api/call/page
//   (call-page.ts) with a LiveKit token the server signs for this room and this
//   member only. Who is in the call comes from LiveKit itself: its webhook
//   (POST /api/hooks/livekit, signed with the API secret) and a check of the
//   room's participants every 30 s, which also catches a lost webhook.
//
// The page only plays and publishes media; nothing is recorded or stored. Each
// participant's microphone arrives as a track of its own (identity = member id),
// which is where a live transcript (GH-22) can take a speaker's audio.
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { Call } from "../../plugin/lib/protocol";
import { RoomError, type Member, type Message, type Room } from "./room";

export type LivekitConfig = {
  /** What browsers connect to: wss://… (ws:// only on localhost). */
  url: string;
  /** Where this server calls the LiveKit API (the room service); inside compose: http://livekit:7880. */
  apiUrl: string;
  key: string;
  secret: string;
};

const LOCAL = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** LIVEKIT_URL, LIVEKIT_API_KEY, LIVEKIT_API_SECRET (+ LIVEKIT_API_URL). None set: null. A partial or broken set throws. */
export function livekitFromEnv(env: Record<string, string | undefined>): LivekitConfig | null {
  const raw = env.LIVEKIT_URL?.trim() ?? "";
  const key = env.LIVEKIT_API_KEY?.trim() ?? "";
  const secret = env.LIVEKIT_API_SECRET?.trim() ?? "";
  if (!raw && !key && !secret) return null;
  if (!raw || !key || !secret) throw new Error("LiveKit needs all of LIVEKIT_URL, LIVEKIT_API_KEY, LIVEKIT_API_SECRET");
  const url = new URL(raw);
  if (url.protocol !== "wss:" && !(url.protocol === "ws:" && LOCAL.has(url.hostname))) throw new Error("LIVEKIT_URL must be wss://… (ws:// only for localhost)");
  if (url.pathname !== "/" || url.search || url.hash || url.username || url.password) throw new Error("LIVEKIT_URL must be just the origin, like wss://rtc.example.com");
  if (!/^[\w-]{3,64}$/.test(key)) throw new Error("LIVEKIT_API_KEY must be 3–64 letters, digits, _ or -");
  if (secret.length < 32) throw new Error("LIVEKIT_API_SECRET must be at least 32 characters");
  const api = new URL(env.LIVEKIT_API_URL?.trim() || raw.replace(/^ws/, "http"));
  if (api.protocol !== "http:" && api.protocol !== "https:") throw new Error("LIVEKIT_API_URL must be http(s)://…");
  return { url: url.origin, apiUrl: api.origin, key, secret };
}

/** A call that everybody left ends after this long; a short gap (reload, reconnect) keeps it. */
export const EMPTY_CALL_MS = 3 * 60_000;
/** A LiveKit call nobody joined is closed after this long (a meet.jit.si link: the chat cannot know). */
export const NOBODY_JOINED_MS = 3600_000;
/** A call nobody ended is closed after this long. */
export const MAX_CALL_MS = 12 * 3600_000;
/** How often the server asks LiveKit who is in each open call (the webhook is the fast path). */
export const RECONCILE_MS = 30_000;
/**
 * A join token only gets a person into the room: once connected, LiveKit refreshes it for the
 * session itself. It is short so a token left in a tab is soon worth nothing; a reload after
 * that asks the chat for a new one.
 */
export const TOKEN_TTL_S = 3600;
/** A repeated start by the same person in the same channel returns the call it already made. */
const START_DEDUP_MS = 15_000;
/** The webhook token of LiveKit lives 5 min; a little skew either way. */
const CLOCK_SKEW_S = 60;

/**
 * `provider` is stored as the plugins see it (meet | jaas), so a server rolled back to 0.7 still
 * serves a state every plugin can parse. Which embedded backend a call runs on is `backend`:
 * `livekit`, or null for a JaaS call of server 0.7 (that support is gone; open ones are closed).
 */
type CallRow = { id: string; channel_id: string; root_id: number; provider: "meet" | "jaas"; backend: "livekit" | null; room: string; started_by: string; started_at: number; ended_at: number | null };
type Kind = "meet" | "livekit" | "jaas";
const kind = (r: CallRow): Kind => (r.provider === "meet" ? "meet" : r.backend === "livekit" ? "livekit" : "jaas");

// Only additions: plugins and older servers keep reading the same tables.
const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS calls (id TEXT PRIMARY KEY, channel_id TEXT NOT NULL, root_id INTEGER NOT NULL UNIQUE, provider TEXT NOT NULL, room TEXT NOT NULL, started_by TEXT NOT NULL, started_at INTEGER NOT NULL, ended_at INTEGER)`,
  `CREATE TABLE IF NOT EXISTS call_presence (call_id TEXT NOT NULL, member_id TEXT NOT NULL, joined_at INTEGER NOT NULL, last_seen INTEGER NOT NULL, active INTEGER NOT NULL, PRIMARY KEY (call_id, member_id))`,
  `CREATE INDEX IF NOT EXISTS calls_room ON calls (room)`,
];
/** Columns added after a table was created (ALTER TABLE has no IF NOT EXISTS). */
const COLUMNS: [table: string, column: string, type: string][] = [["calls", "backend", "TEXT"]];

const b64url = (v: string | Buffer) => Buffer.from(v).toString("base64url");

/** A JWT signed with HMAC-SHA256: the only kind LiveKit uses for its API keys. */
export function signHs256(secret: string, claims: object): string {
  const head = b64url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const body = b64url(JSON.stringify(claims));
  return `${head}.${body}.${createHmac("sha256", secret).update(`${head}.${body}`).digest("base64url")}`;
}

/** The claims of a JWT this secret signed with HS256, or null. Dates are the caller's business. */
export function verifyHs256(secret: string, jwt: string): Record<string, unknown> | null {
  const parts = jwt.split(".");
  if (parts.length !== 3) return null;
  const [head, body, sig] = parts as [string, string, string];
  const want = Buffer.from(createHmac("sha256", secret).update(`${head}.${body}`).digest("base64url"));
  const got = Buffer.from(sig);
  if (got.length !== want.length || !timingSafeEqual(got, want)) return null;
  try {
    const h = JSON.parse(Buffer.from(head, "base64url").toString()) as { alg?: unknown };
    if (h.alg !== "HS256") return null;
    const c = JSON.parse(Buffer.from(body, "base64url").toString()) as unknown;
    return c && typeof c === "object" && !Array.isArray(c) ? (c as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

type Fetch = (input: string, init: RequestInit) => Promise<Response>;

export class Calls {
  private readonly fetch: Fetch;
  private readonly log: (s: string) => void;
  private reconciling = false;
  /** The session (participant sid) a member joined with last, per call: a «left» of an older one (bb window → browser) is not a leave. */
  private readonly sids = new Map<string, string>();
  constructor(
    private readonly room: Room,
    readonly livekit: LivekitConfig | null,
    opts: { fetch?: Fetch; log?: (s: string) => void } = {},
  ) {
    for (const s of SCHEMA) room.db.exec(s);
    for (const [table, column, type] of COLUMNS) {
      const have = (room.db.query(`PRAGMA table_info(${table})`).all() as { name: string }[]).some((c) => c.name === column);
      if (!have) room.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
    }
    this.fetch = opts.fetch ?? ((input, init) => fetch(input, init));
    this.log = opts.log ?? ((s) => console.log(s));
  }

  private get db() {
    return this.room.db;
  }
  private row(id: string): CallRow {
    const r = this.db.query(`SELECT * FROM calls WHERE id = ?`).get(id) as CallRow | null;
    if (!r) throw new RoomError(404, `no call ${id}`);
    return r;
  }
  private view(r: CallRow): Call {
    const people = this.db.query(`SELECT member_id, active FROM call_presence WHERE call_id = ? ORDER BY joined_at, member_id`).all(r.id) as { member_id: string; active: number }[];
    return {
      id: r.id,
      channel_id: r.channel_id,
      root_id: r.root_id,
      // "jaas" means «joined through the room's call page»: plugins 0.8–0.10 know only meet and jaas
      provider: r.provider,
      url: r.provider === "meet" ? `https://meet.jit.si/${r.room}` : null,
      started_by: r.started_by,
      started_at: r.started_at,
      ended_at: r.ended_at,
      active: people.filter((p) => p.active).map((p) => p.member_id),
      participants: people.map((p) => p.member_id),
    };
  }
  private changed(id: string): Call {
    const call = this.view(this.row(id));
    this.room.emit("call.updated", { call });
    return call;
  }

  list(limit = 500): Call[] {
    return (this.db.query(`SELECT * FROM calls ORDER BY started_at DESC LIMIT ?`).all(limit) as CallRow[]).map((r) => this.view(r));
  }

  /** A new call: an unguessable room of its own and a root message in the channel to hold it. */
  start(caller: Member, channel: string): { call: Call; message: Message } {
    const ch = this.room.channelByName(channel) ?? this.room.channel(channel);
    if (!ch) throw new RoomError(404, `no channel ${channel}`);
    const now = this.room.now();
    const recent = this.db.query(`SELECT * FROM calls WHERE channel_id = ? AND started_by = ? AND ended_at IS NULL AND started_at > ?`).get(ch.id, caller.id, now - START_DEDUP_MS) as CallRow | null;
    if (recent) return { call: this.view(recent), message: this.room.message(recent.root_id)! };
    const provider = this.livekit ? "jaas" : "meet";
    const name = `bb-${randomBytes(18).toString("base64url")}`;
    const text = provider === "meet" ? `📞 Созвон: https://meet.jit.si/${name}` : "📞 Созвон. Войти: кнопка под этим сообщением на странице «Команда». Кнопки нет — обновите плагин team до 0.10.";
    const { message } = this.room.postMessage(caller, { channel: ch.id, text });
    const id = `call_${randomBytes(9).toString("hex")}`;
    this.db
      .query(`INSERT INTO calls (id, channel_id, root_id, provider, backend, room, started_by, started_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, ch.id, message.id, provider, this.livekit ? "livekit" : null, name, caller.id, now);
    return { call: this.changed(id), message };
  }

  /** Closes the call in the chat; a LiveKit room is closed for everybody in it too. */
  end(id: string): Call {
    const r = this.row(id);
    if (r.ended_at !== null) return this.view(r);
    this.db.query(`UPDATE calls SET ended_at = ? WHERE id = ?`).run(this.room.now(), id);
    this.db.query(`UPDATE call_presence SET active = 0 WHERE call_id = ?`).run(id);
    if (kind(r) === "livekit") this.closeRoom(r.room);
    return this.changed(id);
  }

  /** Where this member joins: the external link, or the path of the call page with their token in the fragment. */
  join(caller: Member, id: string): { url: string } | { path: string } {
    const r = this.row(id);
    if (r.ended_at !== null) throw new RoomError(409, "созвон уже завершён");
    if (kind(r) === "meet") return { url: `https://meet.jit.si/${r.room}` };
    if (kind(r) !== "livekit") throw new RoomError(409, "этот созвон шёл через JaaS, которого больше нет: начните новый");
    if (!this.livekit) throw new RoomError(503, "на сервере больше нет ключей LiveKit");
    const data = { url: this.livekit.url, token: this.joinToken(caller, r.room) };
    return { path: `/api/call/page#${b64url(JSON.stringify(data))}` };
  }

  /** Join this one room as this member, publish only camera and microphone; nothing else (no admin, no recording, no data). */
  private joinToken(m: Member, room: string): string {
    const iat = Math.floor(this.room.now() / 1000);
    return signHs256(this.livekit!.secret, {
      iss: this.livekit!.key,
      sub: m.id,
      name: m.name,
      nbf: iat - 10,
      exp: iat + TOKEN_TTL_S,
      jti: randomBytes(9).toString("hex"),
      video: { room, roomJoin: true, canSubscribe: true, canPublish: true, canPublishSources: ["camera", "microphone"], canPublishData: false, canUpdateOwnMetadata: false },
    });
  }

  /** The room service of LiveKit (Twirp, JSON). Null when the room does not exist. */
  private async api(method: "ListParticipants" | "RemoveParticipant" | "DeleteRoom", room: string, body: object): Promise<Record<string, unknown> | null> {
    const lk = this.livekit!;
    const iat = Math.floor(Date.now() / 1000);
    // DeleteRoom needs roomCreate; the rest roomAdmin of this one room
    const video = method === "DeleteRoom" ? { roomCreate: true } : { roomAdmin: true, room };
    const token = signHs256(lk.secret, { iss: lk.key, nbf: iat - 10, exp: iat + 60, video });
    const res = await this.fetch(`${lk.apiUrl}/twirp/livekit.RoomService/${method}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ room, ...body }),
      redirect: "error",
      signal: AbortSignal.timeout(5000),
    });
    if (res.status === 404) return null;
    const text = await res.text();
    if (!res.ok) throw new Error(`LiveKit ${method}: ${res.status} ${text.slice(0, 200)}`);
    return text ? (JSON.parse(text) as Record<string, unknown>) : {};
  }
  private closeRoom(room: string) {
    if (!this.livekit) return;
    this.api("DeleteRoom", room, {}).catch((e) => this.log(`LiveKit: room ${room} not closed: ${e instanceof Error ? e.message : String(e)}`));
  }
  private kick(room: string, identity: string) {
    this.api("RemoveParticipant", room, { identity }).catch((e) => this.log(`LiveKit: ${identity} not removed from ${room}: ${e instanceof Error ? e.message : String(e)}`));
  }

  /** Marks a member in or out of a call; an event only when that changes. */
  private mark(callId: string, memberId: string, inCall: boolean): boolean {
    const now = this.room.now();
    const prev = this.db.query(`SELECT active FROM call_presence WHERE call_id = ? AND member_id = ?`).get(callId, memberId) as { active: number } | null;
    if (inCall) {
      this.db
        .query(`INSERT INTO call_presence (call_id, member_id, joined_at, last_seen, active) VALUES (?, ?, ?, ?, 1) ON CONFLICT DO UPDATE SET last_seen = excluded.last_seen, active = 1`)
        .run(callId, memberId, now, now);
      return !prev?.active;
    }
    if (!prev?.active) return false;
    this.db.query(`UPDATE call_presence SET active = 0, last_seen = ? WHERE call_id = ? AND member_id = ?`).run(now, callId, memberId);
    return true;
  }

  /**
   * A webhook of LiveKit. `auth` is its Authorization header: a JWT of our API key whose
   * `sha256` claim is the hash of this exact body. Anything else is refused before the body is read as JSON.
   */
  hook(auth: string | null, body: string): void {
    const lk = this.livekit;
    if (!lk) throw new RoomError(404, "not found");
    const claims = verifyHs256(lk.secret, (auth ?? "").replace(/^Bearer /, ""));
    const now = Math.floor(this.room.now() / 1000);
    const sha = createHash("sha256").update(body).digest("base64");
    if (!claims || claims.iss !== lk.key || claims.sha256 !== sha || typeof claims.exp !== "number" || claims.exp + CLOCK_SKEW_S < now || (typeof claims.nbf === "number" && claims.nbf - CLOCK_SKEW_S > now)) throw new RoomError(401, "unauthorized");
    let ev: { event?: unknown; room?: { name?: unknown }; participant?: { identity?: unknown } };
    try {
      ev = JSON.parse(body);
    } catch {
      throw new RoomError(400, "bad json");
    }
    const roomName = typeof ev.room?.name === "string" ? ev.room.name : null;
    if (!roomName) return;
    const r = this.db.query(`SELECT * FROM calls WHERE room = ? AND backend = 'livekit'`).get(roomName) as CallRow | null;
    if (!r) return;
    const identity = typeof ev.participant?.identity === "string" ? ev.participant.identity : null;
    const sid = typeof (ev.participant as { sid?: unknown } | undefined)?.sid === "string" ? (ev.participant as { sid: string }).sid : null;
    const key = `${r.id}/${identity}`;
    if (r.ended_at !== null) {
      // a tab rejoined with a token issued before the end: the room stays closed
      if (ev.event === "participant_joined") this.closeRoom(r.room);
      return;
    }
    let changed = false;
    if (ev.event === "participant_joined" && identity) {
      if (!this.room.isActive(identity)) return this.kick(r.room, identity); // revoked after the token was issued
      if (sid) this.sids.set(key, sid);
      changed = this.mark(r.id, identity, true);
    } else if (ev.event === "participant_left" && identity) {
      const last = this.sids.get(key);
      if (last && sid && last !== sid) return; // the same person is still in with a newer session
      this.sids.delete(key);
      changed = this.mark(r.id, identity, false);
    } else if (ev.event === "room_finished") for (const id of this.view(r).active) changed = this.mark(r.id, id, false) || changed;
    if (changed) this.changed(r.id);
  }

  /**
   * Asks LiveKit who is in every open call and makes the chat agree: catches a lost webhook,
   * and removes a member whose token was revoked after they joined. If LiveKit does not
   * answer, nothing changes (the call does not look empty because the server is down).
   */
  async reconcile(): Promise<void> {
    if (!this.livekit || this.reconciling) return;
    this.reconciling = true;
    try {
      const open = this.db.query(`SELECT * FROM calls WHERE ended_at IS NULL AND backend = 'livekit'`).all() as CallRow[];
      for (const r of open) {
        let res: Record<string, unknown> | null;
        try {
          res = await this.api("ListParticipants", r.room, {});
        } catch (e) {
          this.log(`LiveKit: who is in ${r.id}: ${e instanceof Error ? e.message : String(e)}`);
          continue;
        }
        if (this.row(r.id).ended_at !== null) continue; // ended while we asked
        const list = Array.isArray(res?.participants) ? (res.participants as { identity?: unknown }[]) : [];
        const here = new Set<string>();
        for (const p of list) {
          if (typeof p.identity !== "string") continue;
          if (this.room.isActive(p.identity)) here.add(p.identity);
          else this.kick(r.room, p.identity);
        }
        let changed = false;
        for (const id of here) changed = this.mark(r.id, id, true) || changed;
        for (const id of this.view(r).active) if (!here.has(id)) changed = this.mark(r.id, id, false) || changed;
        if (changed) this.changed(r.id);
      }
    } finally {
      this.reconciling = false;
    }
  }

  /** End calls that emptied or ran too long. Called on a timer. */
  sweep(): void {
    const now = this.room.now();
    const open = this.db.query(`SELECT * FROM calls WHERE ended_at IS NULL`).all() as CallRow[];
    for (const r of open) {
      const p = this.db.query(`SELECT COUNT(*) n, SUM(active) active, MAX(last_seen) last FROM call_presence WHERE call_id = ?`).get(r.id) as { n: number; active: number | null; last: number | null };
      const k = kind(r);
      const emptied = k === "livekit" && p.n > 0 && !p.active && now - p.last! > EMPTY_CALL_MS;
      const unused = k === "livekit" && p.n === 0 && now - r.started_at > NOBODY_JOINED_MS;
      if (k === "jaas" || emptied || unused || now - r.started_at > MAX_CALL_MS) this.end(r.id);
    }
  }
}
