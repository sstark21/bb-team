// HTTP + WebSocket front of the room (Bun.serve).
//
// REST under /api with `Authorization: Bearer <member token>`; WebSocket at
// /api/ws authenticates with its first message {type:"auth", token, since}
// so the token never lands in a URL or proxy log.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Server, ServerWebSocket } from "bun";
import { MAX_FILE_BYTES } from "../../plugin/lib/protocol";
import { callAsset, callPage, callScript } from "./call-page";
import { Calls, RECONCILE_MS, type LivekitConfig } from "./calls";
import { linearChange, linearSignatureOk, MAX_SKEW_MS, MAX_WEBHOOK_BYTES } from "./linear";
import { MIN_PLUGIN_VERSION, Room, RoomError, SERVER_VERSION, type Member, type RoomEvent } from "./room";

export { MAX_FILE_BYTES };
const REPLAY_LIMIT = 2000;
/**
 * Sockets that connected but have not authenticated yet. A new connection is
 * always accepted; when there are too many (per address or overall) the
 * OLDEST unauthenticated socket is closed. A member authenticates within
 * milliseconds, so idle sockets of someone else cannot lock members out.
 */
const MAX_PENDING_PER_IP = 20;
const MAX_PENDING_SOCKETS = 500;
const AUTH_TIMEOUT_MS = 3000;

type WsData = { member: Member | null; tokenGen: number; ip: string; authTimer: ReturnType<typeof setTimeout> | null };

export type RoomServer = { server: Server<WsData>; url: string; stop: () => void; online: () => string[] };

export function filePath(dataDir: string, sha: string) {
  return join(dataDir, "files", sha.slice(0, 2), sha);
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8" } });
const bearer = (req: Request) => req.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? null;
const num = (v: string | null) => (v && /^\d+$/.test(v) ? Number(v) : undefined);

export const LINEAR_HOOK_PATH = "/api/hooks/linear";
export const LIVEKIT_HOOK_PATH = "/api/hooks/livekit";
/** A LiveKit webhook is a few KB of JSON. */
const MAX_LIVEKIT_HOOK_BYTES = 64 * 1024;

/**
 * The version in plugin/package.json when this server can serve the plugin archive
 * (the image ships the archive and that package.json; a server run from the repository
 * packs plugin/ itself), else null.
 */
export function servedPluginVersion(root: string): string | null {
  if (!existsSync(join(root, "team-plugin.tar.gz")) && !existsSync(join(root, "plugin", "server.ts"))) return null;
  try {
    const v = (JSON.parse(readFileSync(join(root, "plugin", "package.json"), "utf8")) as { version?: unknown }).version;
    return typeof v === "string" && /^\d+\.\d+\.\d+$/.test(v) ? v : null;
  } catch {
    return null;
  }
}

export function startServer(room: Room, opts: { port: number; hostname?: string; dataDir: string; log?: (s: string) => void; linearSecret?: string | null; now?: () => number; livekit?: LivekitConfig | null; callFrameAncestors?: string[]; fetch?: (input: string, init: RequestInit) => Promise<Response> }): RoomServer {
  const log = opts.log ?? ((s: string) => console.log(`[${new Date().toISOString()}] ${s}`));
  const calls = new Calls(room, opts.livekit ?? null, { log, fetch: opts.fetch });
  // build the call page now: a broken bundle shows in the log at start, not at the first call
  if (calls.livekit) callScript().catch((e) => log(`call page: ${e instanceof Error ? e.message : String(e)}`));
  mkdirSync(join(opts.dataDir, "files"), { recursive: true });
  const sockets = new Map<string, Set<ServerWebSocket<WsData>>>();
  /** Unauthenticated sockets, oldest first (Set keeps insertion order). */
  const pendingAll = new Set<ServerWebSocket<WsData>>();
  const pendingByIp = new Map<string, Set<ServerWebSocket<WsData>>>();
  const unpend = (ws: ServerWebSocket<WsData>) => {
    pendingAll.delete(ws);
    const set = pendingByIp.get(ws.data.ip);
    set?.delete(ws);
    if (set && !set.size) pendingByIp.delete(ws.data.ip);
  };
  const evictOldest = (set: Set<ServerWebSocket<WsData>>) => {
    const oldest = set.values().next().value;
    if (oldest) {
      unpend(oldest);
      oldest.close(4002, "too many unauthenticated connections");
    }
  };
  const pluginRoot = join(import.meta.dir, "..", "..");
  /** The version of the plugin this server serves: members update to it, not to whatever main has. */
  const pluginVersion = servedPluginVersion(pluginRoot);
  const info = () => ({ version: SERVER_VERSION, minPluginVersion: MIN_PLUGIN_VERSION, instance: room.instance(), pluginVersion });
  const linearSecret = opts.linearSecret?.trim() || null;
  room.linearWebhook = !!linearSecret;
  const now = opts.now ?? Date.now;

  /**
   * The only route without a member token. Without LINEAR_WEBHOOK_SECRET it does
   * not exist (404). A delivery must carry a valid HMAC of its raw body and a
   * timestamp within a minute; a repeated delivery id is acknowledged and dropped.
   */
  async function linearHook(req: Request): Promise<Response> {
    if (!linearSecret || req.method !== "POST") return json({ error: "not found" }, 404);
    const len = Number(req.headers.get("content-length") ?? "0");
    if (len > MAX_WEBHOOK_BYTES) return json({ error: "too large" }, 413);
    const raw = new Uint8Array(await req.arrayBuffer());
    if (raw.length > MAX_WEBHOOK_BYTES) return json({ error: "too large" }, 413);
    if (!linearSignatureOk(raw, req.headers.get("linear-signature"), linearSecret)) {
      log(`linear hook: bad signature`);
      return json({ error: "bad signature" }, 401);
    }
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(new TextDecoder().decode(raw)) as Record<string, unknown>;
    } catch {
      return json({ error: "body must be JSON" }, 400);
    }
    const ts = Number(payload.webhookTimestamp);
    if (!Number.isFinite(ts) || Math.abs(now() - ts) > MAX_SKEW_MS) {
      log(`linear hook: stale timestamp ${payload.webhookTimestamp}`);
      return json({ error: "stale delivery" }, 401);
    }
    const delivery = req.headers.get("linear-delivery");
    if (delivery && room.deliverySeen(delivery)) return json({ ok: true, duplicate: true });
    const change = linearChange(payload);
    const ch = change ? room.linearChannel(change) : null;
    let out: Record<string, unknown> = { ok: true, ignored: true };
    if (change && !ch) {
      log(`linear hook: ${change.meta.identifier} ${change.meta.event}: no route for team ${change.teamKey ?? "?"}`);
      out = { ok: true, routed: false };
    } else if (change && ch) {
      const message = room.postAppMessage("linear", ch.id, change.text, { linear: change.meta });
      log(`linear hook: ${change.meta.identifier} ${change.meta.event} → #${ch.name} (${message.id})`);
      out = { ok: true, message_id: message.id };
    }
    if (delivery) room.markDelivery(delivery);
    return json(out);
  }

  const online = () => [...sockets.entries()].filter(([, s]) => s.size > 0).map(([id]) => id);
  const sendAll = (msg: unknown) => {
    const text = JSON.stringify(msg);
    for (const set of sockets.values()) for (const ws of set) ws.send(text);
  };
  const presence = () => sendAll({ type: "presence", online: online() });
  const closeMember = (memberId: string, reason: string) => {
    for (const ws of sockets.get(memberId) ?? []) ws.close(4001, reason);
  };

  // Events reach sockets in id order exactly once. Events written by another
  // process (team-admin) are picked up from the table by the sweep below.
  let broadcastUpTo = room.lastEventId();
  const fanOut = () => {
    if (room.lastEventId() <= broadcastUpTo) return;
    const { events } = room.eventsSince(broadcastUpTo, 1000);
    for (const e of events) sendAll({ type: "event", event: e });
    broadcastUpTo = events.at(-1)?.id ?? broadcastUpTo;
  };
  room.onEvent = () => fanOut();
  room.onCredentialsChanged = (id, reason) => closeMember(id, reason);

  // Revoke or rotate from `team-admin` (another process) closes live sockets within 2 s:
  // every socket remembers the token generation it authenticated with.
  const sweep = setInterval(() => {
    for (const [id, set] of sockets) {
      const gen = room.tokenGen(id);
      for (const ws of set) if (gen === null || gen !== ws.data.tokenGen) ws.close(4001, gen === null ? "revoked" : "token changed");
    }
    try {
      calls.sweep();
    } catch (e) {
      log(`calls sweep: ${e instanceof Error ? e.message : String(e)}`);
    }
    fanOut();
  }, 2000);
  // Who is in each open LiveKit call, from LiveKit itself (the webhook is the fast path).
  const reconcile = setInterval(() => {
    calls
      .reconcile()
      .then(fanOut)
      .catch((e) => log(`calls reconcile: ${e instanceof Error ? e.message : String(e)}`));
  }, RECONCILE_MS);
  // Keeps Cloudflare and NATs from idling the connection out.
  const ping = setInterval(() => sendAll({ type: "ping", at: Date.now() }), 30_000);

  /**
   * The plugin's sources, so a colleague installs it with their member token and
   * needs no access to the repository. The image ships the archive; a server run
   * from the repository packs it on demand.
   */
  let archive: string | null | undefined;
  const pluginArchive = (): string | null => {
    if (archive !== undefined) return archive;
    const root = pluginRoot;
    const built = join(root, "team-plugin.tar.gz");
    if (existsSync(built)) return (archive = built);
    if (!existsSync(join(root, "plugin", "server.ts"))) return (archive = null);
    const out = join(opts.dataDir, "team-plugin.tar.gz");
    // Stage a copy and install the production dependencies into it: bb does not install them for a path install.
    const stage = mkdtempSync(join(tmpdir(), "team-plugin-"));
    try {
      const sh = (cmd: string[], cwd?: string) => Bun.spawnSync(cmd, { cwd, env: { ...process.env, COPYFILE_DISABLE: "1" } }).exitCode === 0;
      if (!sh(["tar", "-cf", join(stage, "src.tar"), "--exclude=node_modules", "--exclude=dist", "--exclude=.bb-plugin", "--exclude=.env", "--exclude=*.env", "-C", root, "plugin"])) return (archive = null);
      if (!sh(["tar", "-xf", join(stage, "src.tar"), "-C", stage])) return (archive = null);
      if (!sh([process.execPath, "install", "--production", "--frozen-lockfile", "--backend=copyfile"], join(stage, "plugin"))) return (archive = null);
      if (!sh(["tar", "-czf", out, "-C", stage, "plugin"])) return (archive = null);
    } finally {
      rmSync(stage, { recursive: true, force: true });
    }
    return (archive = out);
  };

  const state = (me: Member) => ({
    me,
    server: info(),
    channels: room.channels(),
    members: room.members().map((m) => ({ id: m.id, name: m.name, revoked: !!m.revoked_at, online: online().includes(m.id) })),
    agents: room.agents(),
    integrations: room.integrations(),
    tasks: room.tasks(),
    calls: calls.list(),
    last_event_id: room.lastEventId(),
  });

  async function api(req: Request, url: URL, me: Member): Promise<Response> {
    const p = url.pathname;
    const m = req.method;
    const body = async () => {
      try {
        return (await req.json()) as Record<string, unknown>;
      } catch {
        throw new RoomError(400, "body must be JSON");
      }
    };
    let mm: RegExpMatchArray | null;

    if (m === "GET" && p === "/api/me") return json({ me, server: info() });
    if (m === "GET" && p === "/api/state") return json(state(me));
    if (m === "GET" && p === "/api/events") {
      const since = num(url.searchParams.get("since")) ?? 0;
      const limit = Math.min(num(url.searchParams.get("limit")) ?? 500, REPLAY_LIMIT);
      return json({ ...room.eventsSince(since, limit), last_event_id: room.lastEventId(), instance: room.instance() });
    }
    if (m === "GET" && p === "/api/messages") {
      const channel = url.searchParams.get("channel") ?? "general";
      return json({ messages: room.messages(channel, { before: num(url.searchParams.get("before")), limit: num(url.searchParams.get("limit")), withReplies: url.searchParams.get("replies") === "1" }) });
    }
    if (m === "GET" && (mm = p.match(/^\/api\/threads\/(\d+)$/))) {
      const id = Number(mm[1]);
      const messages = room.thread(id);
      if (!messages.length) throw new RoomError(404, `no message ${id}`);
      const root = messages[0]!.id;
      return json({ messages, invocations: room.invocationsForRoot(root), task: room.task(root) });
    }
    if (m === "POST" && (mm = p.match(/^\/api\/threads\/(\d+)\/task$/))) {
      const b = await body();
      return json({ task: room.setTask(me, Number(mm[1]), b.action as never) });
    }
    if (m === "POST" && (mm = p.match(/^\/api\/threads\/(\d+)\/assign$/))) {
      const b = await body();
      return json(room.assignAgent(me, Number(mm[1]), String(b.agent ?? "")), 201);
    }
    if (m === "POST" && p === "/api/calls") {
      const b = await body();
      return json(calls.start(me, String(b.channel ?? "general")), 201);
    }
    if (m === "POST" && (mm = p.match(/^\/api\/calls\/(call_[0-9a-f]+)\/(join|end)$/))) {
      return json(mm[2] === "end" ? { call: calls.end(mm[1]!) } : calls.join(me, mm[1]!));
    }
    if (m === "GET" && p === "/api/plugin.tar.gz") {
      const file = pluginArchive();
      if (!file) throw new RoomError(404, "this server has no plugin archive");
      return new Response(Bun.file(file), { headers: { "content-type": "application/gzip", "content-disposition": 'attachment; filename="team-plugin.tar.gz"' } });
    }
    if (m === "POST" && p === "/api/messages") {
      const b = await body();
      const res = room.postMessage(me, {
        channel: String(b.channel ?? "general"),
        text: String(b.text ?? ""),
        root_id: typeof b.root_id === "number" ? b.root_id : null,
        file_ids: Array.isArray(b.file_ids) ? b.file_ids.map(String) : [],
        as_agent: typeof b.as_agent === "string" ? b.as_agent : null,
        invocation_id: typeof b.invocation_id === "string" ? b.invocation_id : null,
        final: b.final === true,
      });
      return json(res, res.duplicate ? 200 : 201);
    }
    if (m === "POST" && p === "/api/files") {
      const len = Number(req.headers.get("content-length") ?? "0");
      if (len > MAX_FILE_BYTES) throw new RoomError(413, `file is larger than ${MAX_FILE_BYTES / 1024 / 1024} MB`);
      let name: string;
      try {
        name = decodeURIComponent(req.headers.get("x-file-name") ?? "file");
      } catch {
        throw new RoomError(400, "x-file-name must be percent-encoded UTF-8");
      }
      if (len) room.checkUploadQuota(me, len);
      const buf = new Uint8Array(await req.arrayBuffer());
      if (!buf.length) throw new RoomError(400, "empty file");
      if (buf.length > MAX_FILE_BYTES) throw new RoomError(413, "file too large");
      const sha = createHash("sha256").update(buf).digest("hex");
      // The record goes first: quota check and insert run without an await between them,
      // so two parallel uploads cannot both slip under the quota, and a refused upload
      // never touches the disk. Bytes are written only if this content is new.
      const file = room.addFile(me, { sha256: sha, name, mime: req.headers.get("content-type") ?? "application/octet-stream", size: buf.length });
      const path = filePath(opts.dataDir, sha);
      if (!existsSync(path)) {
        try {
          mkdirSync(join(opts.dataDir, "files", sha.slice(0, 2)), { recursive: true });
          await Bun.write(path, buf);
        } catch (e) {
          room.removeFile(file.id);
          throw e;
        }
      }
      return json({ file }, 201);
    }
    if (m === "GET" && (mm = p.match(/^\/api\/files\/(f_[0-9a-f]+)$/))) {
      const f = room.file(mm[1]!);
      if (!f) throw new RoomError(404, "no file");
      return new Response(Bun.file(filePath(opts.dataDir, f.sha256)), {
        headers: { "content-type": f.mime, "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(f.name)}`, "x-content-type-options": "nosniff" },
      });
    }
    if (m === "POST" && p === "/api/agents") {
      const b = await body();
      return json({ agent: room.addAgent(me, String(b.handle ?? ""), String(b.title ?? "")) }, 201);
    }
    if (m === "POST" && (mm = p.match(/^\/api\/agents\/([a-z0-9_.-]+)\/access-request$/))) {
      const b = await body();
      if (typeof b.channel !== "string" || !b.channel) throw new RoomError(400, "channel is required");
      return json(room.requestAgentAccess(me, mm[1]!, b.channel, typeof b.root_id === "number" ? b.root_id : null));
    }
    if ((mm = p.match(/^\/api\/agents\/([a-z0-9_.-]+)$/))) {
      if (m === "PATCH") {
        const b = await body();
        return json({ agent: room.updateAgent(me, mm[1]!, { title: typeof b.title === "string" ? b.title : undefined, policy: b.policy as "all" | "owner" | undefined }) });
      }
      if (m === "DELETE") return json({ agent: room.removeAgent(me, mm[1]!) });
    }
    if ((mm = p.match(/^\/api\/channels\/([a-z0-9_.-]+)\/agents\/([a-z0-9_.-]+)$/)) && (m === "PUT" || m === "DELETE")) {
      return json({ channel: room.setChannelAgent(me, mm[1]!, mm[2]!, m === "PUT") });
    }
    if (m === "GET" && p === "/api/invocations/pending") return json({ invocations: room.pendingFor(me) });
    if (m === "GET" && p === "/api/invocations") return json({ invocations: room.recentInvocations() });
    if (m === "GET" && p === "/api/invocations/open") return json({ invocations: room.openFor(me) });
    if (m === "POST" && (mm = p.match(/^\/api\/invocations\/(inv_[0-9a-f]+)\/cancel$/))) {
      const b = await body();
      return json({ invocation: room.cancelInvocation(me, mm[1]!, typeof b.reason === "string" ? b.reason : null) });
    }
    if (m === "POST" && (mm = p.match(/^\/api\/invocations\/(inv_[0-9a-f]+)\/claim$/))) {
      const b = req.headers.get("content-type")?.includes("json") ? await body() : {};
      const seat = typeof b.seat === "string" && /^[a-z0-9_-]{8,64}$/i.test(b.seat) ? b.seat : null;
      const version = typeof b.version === "string" && /^\d+\.\d+\.\d+$/.test(b.version) ? b.version : null;
      return json(room.claimInvocation(me, mm[1]!, seat, version));
    }
    if (m === "POST" && (mm = p.match(/^\/api\/invocations\/(inv_[0-9a-f]+)\/status$/))) {
      const b = await body();
      return json({ invocation: room.setInvocationStatus(me, mm[1]!, b.status as never, typeof b.error === "string" ? b.error : null) });
    }
    throw new RoomError(404, `no route ${m} ${p}`);
  }

  const server = Bun.serve<WsData>({
    port: opts.port,
    hostname: opts.hostname ?? "0.0.0.0",
    maxRequestBodySize: MAX_FILE_BYTES + 1024 * 1024,
    async fetch(req, srv) {
      const url = new URL(req.url);
      if (url.pathname === "/healthz") return json({ ok: true, version: SERVER_VERSION });
      if (url.pathname === "/api/ws") {
        // Behind the Cloudflare tunnel every request comes from cloudflared; the client address is in this header.
        const ip = req.headers.get("cf-connecting-ip") ?? srv.requestIP(req)?.address ?? "?";
        if (srv.upgrade(req, { data: { member: null, tokenGen: 0, ip, authTimer: null } })) return undefined;
        return json({ error: "websocket upgrade expected" }, 400);
      }
      if (!url.pathname.startsWith("/api/")) return json({ error: "not found" }, 404);
      if (url.pathname === LINEAR_HOOK_PATH) {
        try {
          return await linearHook(req);
        } catch (e) {
          log(`500 linear hook: ${e instanceof Error ? e.stack : String(e)}`);
          return json({ error: "internal error" }, 500);
        }
      }
      // The call page is static (the token rides in the fragment), and LiveKit signs its webhook: no member token.
      if (url.pathname.startsWith("/api/call/page") && req.method === "GET") {
        if (!calls.livekit) return json({ error: "not found" }, 404);
        try {
          if (url.pathname === "/api/call/page") return callPage(calls.livekit.url, opts.callFrameAncestors ?? []);
          if (url.pathname === "/api/call/page.js" || url.pathname === "/api/call/page.css") return await callAsset(url.pathname === "/api/call/page.js" ? "page.js" : "page.css");
        } catch (e) {
          log(`500 call page: ${e instanceof Error ? e.message : String(e)}`);
          return json({ error: "internal error" }, 500);
        }
        return json({ error: "not found" }, 404);
      }
      if (url.pathname === LIVEKIT_HOOK_PATH && req.method === "POST") {
        // LiveKit posts inside compose (http://team:8787). Whatever came through Cloudflare carries
        // cf-connecting-ip (Cloudflare sets it, a client cannot drop it): not LiveKit, not found.
        if (req.headers.has("cf-connecting-ip")) return json({ error: "not found" }, 404);
        try {
          // anyone can reach this route: never buffer a body whose size is unknown
          const len = req.headers.get("content-length");
          if (!len || !/^\d+$/.test(len)) return json({ error: "content-length required" }, 411);
          if (Number(len) > MAX_LIVEKIT_HOOK_BYTES) return json({ error: "too large" }, 413);
          const body = await req.text();
          if (body.length > MAX_LIVEKIT_HOOK_BYTES) return json({ error: "too large" }, 413);
          calls.hook(req.headers.get("authorization"), body);
          fanOut();
          return json({ ok: true });
        } catch (e) {
          if (e instanceof RoomError) {
            if (e.status === 401) log("livekit hook: bad signature");
            return json({ error: e.message }, e.status);
          }
          log(`500 livekit hook: ${e instanceof Error ? e.stack : String(e)}`);
          return json({ error: "internal error" }, 500);
        }
      }
      const me = room.authenticate(bearer(req));
      if (!me) return json({ error: "unauthorized" }, 401);
      try {
        return await api(req, url, me);
      } catch (e) {
        if (e instanceof RoomError) return json({ error: e.message }, e.status);
        log(`500 ${req.method} ${url.pathname}: ${e instanceof Error ? e.stack : String(e)}`);
        return json({ error: "internal error" }, 500);
      }
    },
    websocket: {
      idleTimeout: 120,
      open(ws) {
        pendingAll.add(ws);
        if (!pendingByIp.has(ws.data.ip)) pendingByIp.set(ws.data.ip, new Set());
        const mine = pendingByIp.get(ws.data.ip)!;
        mine.add(ws);
        if (mine.size > MAX_PENDING_PER_IP) evictOldest(mine);
        if (pendingAll.size > MAX_PENDING_SOCKETS) evictOldest(pendingAll);
        ws.data.authTimer = setTimeout(() => ws.close(4001, "auth timeout"), AUTH_TIMEOUT_MS);
      },
      message(ws, raw) {
        let msg: { type?: string; token?: string; since?: number };
        try {
          msg = JSON.parse(String(raw));
        } catch {
          return ws.close(4000, "bad json");
        }
        if (!ws.data.member) {
          if (msg.type !== "auth") return ws.close(4001, "auth first");
          const me = room.authenticate(msg.token);
          if (!me) return ws.close(4001, "unauthorized");
          if (ws.data.authTimer) clearTimeout(ws.data.authTimer);
          ws.data.authTimer = null;
          unpend(ws);
          ws.data.member = me;
          ws.data.tokenGen = room.tokenGen(me.id) ?? 0;
          if (!sockets.has(me.id)) sockets.set(me.id, new Set());
          sockets.get(me.id)!.add(ws);
          const since = typeof msg.since === "number" ? msg.since : room.lastEventId();
          // Replay up to what was already broadcast; later events arrive through fanOut.
          const { events, more } = room.eventsSince(since, REPLAY_LIMIT);
          const replay = events.filter((e) => e.id <= broadcastUpTo);
          ws.send(JSON.stringify({ type: "ready", me, server: info(), last_event_id: room.lastEventId() }));
          // A cursor ahead of the log means the database was restored from a backup.
          if (more || since > room.lastEventId()) ws.send(JSON.stringify({ type: "reset", reason: more ? `more than ${REPLAY_LIMIT} events missed` : "event log is behind the client cursor" }));
          else for (const e of replay) ws.send(JSON.stringify({ type: "event", event: e }));
          ws.send(JSON.stringify({ type: "invocations", invocations: room.pendingFor(me) }));
          presence();
          log(`ws auth ${me.name} since ${since} replay ${events.length}${more ? "+" : ""}`);
          return;
        }
        if (msg.type === "ping") ws.send(JSON.stringify({ type: "pong" }));
      },
      close(ws) {
        if (ws.data.authTimer) {
          clearTimeout(ws.data.authTimer);
          unpend(ws);
        }
        const me = ws.data.member;
        if (!me) return;
        sockets.get(me.id)?.delete(ws);
        if (!sockets.get(me.id)?.size) sockets.delete(me.id);
        presence();
      },
    },
  });

  return {
    server,
    url: `http://${server.hostname === "0.0.0.0" ? "127.0.0.1" : server.hostname}:${server.port}`,
    online,
    stop: () => {
      clearInterval(sweep);
      clearInterval(reconcile);
      clearInterval(ping);
      server.stop(true);
    },
  };
}
