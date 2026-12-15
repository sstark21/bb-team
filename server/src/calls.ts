// Calls in a channel: a Jitsi room per call, who is in it and the history.
//
// - Without JaaS keys a call is a link to a new room on meet.jit.si; the room
//   cannot know who joined, a person ends the call with a button.
// - With JaaS keys (JAAS_*) a member joins through /api/call/page (call-page.ts):
//   the server signs a JWT for the room, and the page reports presence back with
//   a ticket that is good for this call and this member only.
import { createHmac, createPrivateKey, randomBytes, sign, timingSafeEqual, type KeyObject } from "node:crypto";
import type { Call } from "../../plugin/lib/protocol";
import { RoomError, type Member, type Message, type Room } from "./room";

export type JaasConfig = { appId: string; keyId: string; key: KeyObject };

/** JAAS_APP_ID, JAAS_KEY_ID and JAAS_PRIVATE_KEY_B64 (base64 of the PEM). None set: null. A partial or broken set throws. */
export function jaasFromEnv(env: Record<string, string | undefined>): JaasConfig | null {
  const appId = env.JAAS_APP_ID?.trim() ?? "";
  const keyId = env.JAAS_KEY_ID?.trim() ?? "";
  const b64 = env.JAAS_PRIVATE_KEY_B64?.trim() ?? "";
  if (!appId && !keyId && !b64) return null;
  if (!appId || !keyId || !b64) throw new Error("JaaS needs all of JAAS_APP_ID, JAAS_KEY_ID, JAAS_PRIVATE_KEY_B64");
  if (!/^vpaas-magic-cookie-[a-zA-Z0-9]+$/.test(appId)) throw new Error("JAAS_APP_ID must look like vpaas-magic-cookie-…");
  const key = createPrivateKey(Buffer.from(b64, "base64"));
  if (key.asymmetricKeyType !== "rsa") throw new Error("JAAS_PRIVATE_KEY_B64 must be an RSA private key");
  return { appId, keyId: keyId.includes("/") ? keyId : `${appId}/${keyId}`, key };
}

/** A participant whose page has been silent this long has left. The page reports every 20 s. */
export const PRESENCE_TTL_MS = 60_000;
/** A JaaS call that everybody left ends after this long; a short gap (reload) keeps it. */
export const EMPTY_CALL_MS = 3 * 60_000;
/** A call nobody ended is closed after this long. */
export const MAX_CALL_MS = 12 * 3600_000;
const TOKEN_TTL_S = 3 * 3600;
/** A repeated start by the same person in the same channel returns the call it already made. */
const START_DEDUP_MS = 15_000;

type CallRow = { id: string; channel_id: string; root_id: number; provider: "meet" | "jaas"; room: string; started_by: string; started_at: number; ended_at: number | null };

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS calls (id TEXT PRIMARY KEY, channel_id TEXT NOT NULL, root_id INTEGER NOT NULL UNIQUE, provider TEXT NOT NULL, room TEXT NOT NULL, started_by TEXT NOT NULL, started_at INTEGER NOT NULL, ended_at INTEGER)`,
  `CREATE TABLE IF NOT EXISTS call_presence (call_id TEXT NOT NULL, member_id TEXT NOT NULL, joined_at INTEGER NOT NULL, last_seen INTEGER NOT NULL, active INTEGER NOT NULL, PRIMARY KEY (call_id, member_id))`,
];

const b64url = (v: string | Buffer) => Buffer.from(v).toString("base64url");

export class Calls {
  /** Signs presence tickets. Held in memory: the presence route is public and must not read the database to refuse a request. */
  private readonly secret: string;
  constructor(
    private readonly room: Room,
    readonly jaas: JaasConfig | null,
  ) {
    for (const s of SCHEMA) room.db.exec(s);
    room.db.query(`INSERT OR IGNORE INTO meta (key, value) VALUES ('call_secret', ?)`).run(randomBytes(32).toString("hex"));
    this.secret = (room.db.query(`SELECT value FROM meta WHERE key = 'call_secret'`).get() as { value: string }).value;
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
    const provider = this.jaas ? "jaas" : "meet";
    const name = `bb-${randomBytes(18).toString("base64url")}`;
    const text = provider === "meet" ? `📞 Созвон: https://meet.jit.si/${name}` : "📞 Созвон. Войти: кнопка под этим сообщением на странице «Команда». Кнопки нет — обновите плагин team до 0.10.";
    const { message } = this.room.postMessage(caller, { channel: ch.id, text });
    const id = `call_${randomBytes(9).toString("hex")}`;
    this.db.query(`INSERT INTO calls (id, channel_id, root_id, provider, room, started_by, started_at) VALUES (?, ?, ?, ?, ?, ?, ?)`).run(id, ch.id, message.id, provider, name, caller.id, now);
    return { call: this.changed(id), message };
  }

  end(id: string): Call {
    const r = this.row(id);
    if (r.ended_at !== null) return this.view(r);
    this.db.query(`UPDATE calls SET ended_at = ? WHERE id = ?`).run(this.room.now(), id);
    this.db.query(`UPDATE call_presence SET active = 0 WHERE call_id = ?`).run(id);
    return this.changed(id);
  }

  /** Where this member joins: the external link, or the path of the call page with their JWT in the fragment. */
  join(caller: Member, id: string): { url: string } | { path: string } {
    const r = this.row(id);
    if (r.ended_at !== null) throw new RoomError(409, "созвон уже завершён");
    if (r.provider === "meet") return { url: `https://meet.jit.si/${r.room}` };
    if (!this.jaas) throw new RoomError(503, "на сервере больше нет ключей JaaS");
    const iat = Math.floor(this.room.now() / 1000);
    const head = b64url(JSON.stringify({ alg: "RS256", typ: "JWT", kid: this.jaas.keyId }));
    const body = b64url(
      JSON.stringify({
        aud: "jitsi",
        iss: "chat",
        sub: this.jaas.appId,
        room: r.room,
        nbf: iat - 10,
        exp: iat + TOKEN_TTL_S,
        context: {
          user: { id: caller.id, name: caller.name, moderator: "true" },
          features: { livestreaming: "false", recording: "false", transcription: "false", "outbound-call": "false" },
        },
      }),
    );
    const jwt = `${head}.${body}.${b64url(sign("RSA-SHA256", Buffer.from(`${head}.${body}`), this.jaas.key))}`;
    const data = { appId: this.jaas.appId, room: r.room, jwt, ticket: this.ticket(id, caller.id, Math.ceil((r.started_at + MAX_CALL_MS) / 1000)) };
    return { path: `/api/call/page#${b64url(JSON.stringify(data))}` };
  }

  private mac(payload: string): string {
    return createHmac("sha256", this.secret).update(payload).digest("base64url");
  }
  private ticket(callId: string, memberId: string, exp: number): string {
    const payload = `${callId}.${memberId}.${exp}`;
    return `${payload}.${this.mac(payload)}`;
  }

  /** A report from the call page. The ticket is the only credential it has. */
  presence(ticket: string | null, state: unknown): void {
    const parts = (ticket ?? "").split(".");
    const [callId, memberId, exp, mac] = parts;
    if (parts.length !== 4 || !callId || !memberId || !exp || !mac) throw new RoomError(401, "unauthorized");
    const want = Buffer.from(this.mac(`${callId}.${memberId}.${exp}`));
    const got = Buffer.from(mac);
    if (got.length !== want.length || !timingSafeEqual(got, want)) throw new RoomError(401, "unauthorized");
    const now = this.room.now();
    if (Number(exp) * 1000 < now || !this.room.isActive(memberId)) throw new RoomError(401, "unauthorized");
    if (state !== "in" && state !== "out") throw new RoomError(400, "state is in or out");
    if (this.row(callId).ended_at !== null) throw new RoomError(409, "созвон уже завершён");
    const prev = this.db.query(`SELECT active FROM call_presence WHERE call_id = ? AND member_id = ?`).get(callId, memberId) as { active: number } | null;
    if (state === "in") {
      this.db
        .query(`INSERT INTO call_presence (call_id, member_id, joined_at, last_seen, active) VALUES (?, ?, ?, ?, 1) ON CONFLICT DO UPDATE SET last_seen = excluded.last_seen, active = 1`)
        .run(callId, memberId, now, now);
      if (!prev?.active) this.changed(callId); // heartbeats stay out of the event log
    } else if (prev?.active) {
      this.db.query(`UPDATE call_presence SET active = 0, last_seen = ? WHERE call_id = ? AND member_id = ?`).run(now, callId, memberId);
      this.changed(callId);
    }
  }

  /** Drop silent participants, end calls that emptied or ran too long. Called on a timer. */
  sweep(): void {
    const now = this.room.now();
    const open = this.db.query(`SELECT * FROM calls WHERE ended_at IS NULL`).all() as CallRow[];
    for (const r of open) {
      const gone = this.db.query(`UPDATE call_presence SET active = 0 WHERE call_id = ? AND active = 1 AND last_seen < ?`).run(r.id, now - PRESENCE_TTL_MS).changes;
      const p = this.db.query(`SELECT COUNT(*) n, SUM(active) active, MAX(last_seen) last FROM call_presence WHERE call_id = ?`).get(r.id) as { n: number; active: number | null; last: number | null };
      if (now - r.started_at > MAX_CALL_MS || (r.provider === "jaas" && p.n > 0 && !p.active && now - p.last! > EMPTY_CALL_MS)) this.end(r.id);
      else if (gone) this.changed(r.id);
    }
  }
}
