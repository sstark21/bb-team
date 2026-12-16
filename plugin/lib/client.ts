// Room client: REST calls and a self-healing WebSocket with cursor catch-up.
// Runs in bb's plugin server (Node) and in Bun (tests, the e2e second member).
// Everything that comes from the server is parsed with the protocol schemas.
import pkg from "../package.json";
import { z } from "zod";
import { realMentions } from "./agent";
import {
  accessRequestResultSchema,
  agentSchema,
  callSchema,
  channelSchema,
  fileMetaSchema,
  invocationSchema,
  memberSchema,
  messageSchema,
  postResultSchema,
  roomEventSchema,
  roomStateSchema,
  serverInfoSchema,
  taskSchema,
  type TaskAction,
  type InvocationStatus,
  type Invocation,
  type Member,
  type PostInput,
  type RoomEvent,
  type ServerInfo,
} from "./protocol";

export * from "./protocol";

export class RoomHttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
  /** The server refused for good (bad input, gone, forbidden); retrying will not help. */
  get permanent() {
    return this.status >= 400 && this.status < 500 && this.status !== 408 && this.status !== 429;
  }
}

const meResult = z.object({ me: memberSchema, server: serverInfoSchema });
const eventsResult = z.object({ events: z.array(z.unknown()), more: z.boolean(), last_event_id: z.number(), instance: z.string().optional() });
const messagesResult = z.object({ messages: z.array(messageSchema) });
const threadResult = z.object({ messages: z.array(messageSchema), invocations: z.array(invocationSchema), task: taskSchema.nullable().optional() });
const taskResult = z.object({ task: taskSchema.nullable() });
const assignResult = z.object({ message: messageSchema, invocations: z.array(invocationSchema), task: taskSchema });
const invocationsResult = z.object({ invocations: z.array(invocationSchema) });
const claimResult = z.object({ invocation: invocationSchema, claimed: z.boolean() });

/** Events of unknown types (a newer server) are skipped, not fatal. */
export function parseEvent(raw: unknown): RoomEvent | null {
  const r = roomEventSchema.safeParse(raw);
  return r.success ? r.data : null;
}

export class RoomClient {
  readonly url: string;
  constructor(
    url: string,
    private readonly token: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {
    this.url = url.replace(/\/+$/, "");
  }

  private async call<S extends z.ZodType>(schema: S, method: string, path: string, body?: unknown, raw?: { bytes: Uint8Array; name: string; mime: string }): Promise<z.infer<S>> {
    const headers: Record<string, string> = { authorization: `Bearer ${this.token}` };
    let payload: BodyInit | undefined;
    if (raw) {
      headers["content-type"] = raw.mime || "application/octet-stream";
      headers["x-file-name"] = encodeURIComponent(raw.name);
      payload = raw.bytes as unknown as BodyInit;
    } else if (body !== undefined) {
      headers["content-type"] = "application/json";
      payload = JSON.stringify(body);
    }
    const res = await this.fetchImpl(`${this.url}${path}`, { method, headers, body: payload, signal: AbortSignal.timeout(60_000) });
    const text = await res.text();
    let data: unknown = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = { error: text.slice(0, 300) };
    }
    if (!res.ok) throw new RoomHttpError(res.status, (data as { error?: string } | null)?.error ?? `HTTP ${res.status}`);
    const parsed = schema.safeParse(data);
    if (!parsed.success) throw new Error(`unexpected response from ${method} ${path}: ${parsed.error.issues[0]?.message ?? "bad shape"}`);
    return parsed.data;
  }

  me() {
    return this.call(meResult, "GET", "/api/me");
  }
  state() {
    return this.call(roomStateSchema, "GET", "/api/state");
  }
  async events(since: number, limit = 500) {
    const r = await this.call(eventsResult, "GET", `/api/events?since=${since}&limit=${limit}`);
    return { ...r, events: r.events.map(parseEvent).filter((e): e is RoomEvent => e !== null) };
  }
  messages(channel: string, opts: { before?: number; limit?: number; replies?: boolean } = {}) {
    const q = new URLSearchParams({ channel });
    if (opts.before) q.set("before", String(opts.before));
    if (opts.limit) q.set("limit", String(opts.limit));
    if (opts.replies) q.set("replies", "1");
    return this.call(messagesResult, "GET", `/api/messages?${q}`);
  }
  thread(rootId: number) {
    return this.call(threadResult, "GET", `/api/threads/${rootId}`);
  }
  /** A person changes the task status of a thread (any message of it). */
  setTask(messageId: number, action: TaskAction) {
    return this.call(taskResult, "POST", `/api/threads/${messageId}/task`, { action });
  }
  /** The owner gives the whole thread to their agent. */
  assignAgent(messageId: number, handle: string) {
    return this.call(assignResult, "POST", `/api/threads/${messageId}/assign`, { agent: handle });
  }
  startCall(channel: string) {
    return this.call(z.object({ call: callSchema, message: messageSchema }), "POST", "/api/calls", { channel });
  }
  joinCall(id: string) {
    return this.call(z.union([z.object({ url: z.string() }), z.object({ path: z.string().startsWith("/api/call/page#") })]), "POST", `/api/calls/${id}/join`, {});
  }
  endCall(id: string) {
    return this.call(z.object({ call: callSchema }), "POST", `/api/calls/${id}/end`, {});
  }
  post(input: PostInput) {
    // every message of this plugin leaves through here: answers, notes, the CLI and the page
    return this.call(postResultSchema, "POST", "/api/messages", input.text ? { ...input, text: realMentions(input.text) } : input);
  }
  upload(bytes: Uint8Array, name: string, mime: string) {
    return this.call(z.object({ file: fileMetaSchema }), "POST", "/api/files", undefined, { bytes, name, mime });
  }
  async download(fileId: string): Promise<Uint8Array> {
    const res = await this.fetchImpl(`${this.url}/api/files/${encodeURIComponent(fileId)}`, { headers: { authorization: `Bearer ${this.token}` }, signal: AbortSignal.timeout(120_000) });
    if (!res.ok) throw new RoomHttpError(res.status, `download ${fileId}: HTTP ${res.status}`);
    return new Uint8Array(await res.arrayBuffer());
  }
  /** The plugin archive the room serves (its sources and production dependencies): the self-update installs it. */
  async pluginArchive(): Promise<Uint8Array> {
    // code that will run with full trust: from the room's own address only, the token never follows a redirect
    const res = await this.fetchImpl(`${this.url}/api/plugin.tar.gz`, { headers: { authorization: `Bearer ${this.token}` }, redirect: "error", signal: AbortSignal.timeout(300_000) });
    if (!res.ok) throw new RoomHttpError(res.status, `plugin archive: HTTP ${res.status}`);
    return new Uint8Array(await res.arrayBuffer());
  }
  addAgent(handle: string, title = "") {
    return this.call(z.object({ agent: agentSchema }), "POST", "/api/agents", { handle, title });
  }
  updateAgent(handle: string, patch: { title?: string; policy?: "all" | "owner" }) {
    return this.call(z.object({ agent: agentSchema }), "PATCH", `/api/agents/${encodeURIComponent(handle)}`, patch);
  }
  /** Ask the owner of a closed agent to open it (a message in the channel that names the owner). */
  requestAccess(handle: string, channel: string, rootId: number | null) {
    return this.call(accessRequestResultSchema, "POST", `/api/agents/${encodeURIComponent(handle)}/access-request`, { channel, root_id: rootId });
  }
  removeAgent(handle: string) {
    return this.call(z.object({ agent: agentSchema }), "DELETE", `/api/agents/${encodeURIComponent(handle)}`);
  }
  setChannelAgent(channel: string, handle: string, present: boolean) {
    return this.call(z.object({ channel: channelSchema }), present ? "PUT" : "DELETE", `/api/channels/${encodeURIComponent(channel)}/agents/${encodeURIComponent(handle)}`);
  }
  pending() {
    return this.call(invocationsResult, "GET", "/api/invocations/pending");
  }
  invocations() {
    return this.call(invocationsResult, "GET", "/api/invocations");
  }
  /** This owner's calls that are taken but not finished (all of them, not the last 200 of the room). */
  openInvocations() {
    return this.call(invocationsResult, "GET", "/api/invocations/open");
  }
  /** Close a call: its owner (or the room admin) gives up on it. */
  cancel(id: string, reason?: string) {
    return this.call(z.object({ invocation: invocationSchema }), "POST", `/api/invocations/${encodeURIComponent(id)}/cancel`, { reason: reason ?? null });
  }
  /** `seat` identifies this bb install: a repeated claim by the same seat succeeds again. */
  claim(id: string, seat?: string) {
    return this.call(claimResult, "POST", `/api/invocations/${encodeURIComponent(id)}/claim`, { seat, version: pkg.version });
  }
  setStatus(id: string, status: InvocationStatus, error?: string | null) {
    return this.call(z.object({ invocation: invocationSchema }), "POST", `/api/invocations/${encodeURIComponent(id)}/status`, { status, error: error ?? null });
  }
}

/**
 * Read every event after the cursor, page by page, and hand each to `apply` (which advances the
 * cursor). `apply` must ignore ids it has seen; the cursor is re-read before each page.
 */
export async function pullEvents(room: Pick<RoomClient, "events">, cursor: () => number, apply: (e: RoomEvent) => Promise<void>, page = 500) {
  for (let more = true; more; ) {
    const r = await room.events(cursor(), page);
    for (const e of r.events) await apply(e);
    // more=true with nothing returned cannot move the cursor: stop instead of looping forever
    more = r.more && r.events.length > 0;
  }
}

/** What the run lifecycle needs from the room; RoomClient implements it, tests wrap it. */
export type RoomPort = Pick<RoomClient, "claim" | "setStatus" | "post" | "thread" | "download" | "invocations" | "openInvocations">;

export type ReadyInfo = { me: Member; server: ServerInfo; last_event_id: number };
export type ConnectionHandlers = {
  /** Last applied event id; replay starts after it. */
  cursor: () => number;
  onEvent: (e: RoomEvent) => void | Promise<void>;
  onInvocations: (items: Invocation[]) => void | Promise<void>;
  onPresence?: (online: string[]) => void;
  /** Runs before replayed events are handled; may resync and move the cursor. */
  onReady?: (info: ReadyInfo) => void | Promise<void>;
  /** The server could not replay everything; reload state from REST. */
  onReset?: () => void | Promise<void>;
  onStatus?: (s: ConnectionStatus) => void;
  log?: (s: string) => void;
  /** No frame for this long (the server pings every 30 s) means a dead socket: drop it and reconnect. Default 90 s. */
  staleMs?: number;
  /** Base of the reconnect backoff (tests shorten it). Default 1000 ms. */
  backoffMs?: number;
};
export type ConnectionStatus = { state: "connecting" | "online" | "offline" | "stopped"; error: string | null; since: number };

type WsLike = {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: { code: number; reason: string }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
};

const wsMessage = z.discriminatedUnion("type", [
  z.object({ type: z.literal("ready"), me: memberSchema, server: serverInfoSchema, last_event_id: z.number() }),
  z.object({ type: z.literal("event"), event: z.unknown() }),
  z.object({ type: z.literal("invocations"), invocations: z.array(invocationSchema) }),
  z.object({ type: z.literal("presence"), online: z.array(z.string()) }),
  z.object({ type: z.literal("reset"), reason: z.string().optional() }),
  z.object({ type: z.literal("ping"), at: z.number().optional() }),
  z.object({ type: z.literal("pong") }),
]);

/** The server pings every 30 s; this long without any frame means the socket is dead (no close frame came). */
const DEFAULT_STALE_MS = 90_000;
/** How often the watchdog looks, at most (it looks more often when staleMs is short). */
const WATCHDOG_MAX_TICK_MS = 10_000;
/** ...and at least this often, so a tiny staleMs in tests cannot spin. */
const WATCHDOG_MIN_TICK_MS = 50;
/** WebSocket close code (4000-4999 are for applications) we use when we drop a silent socket. */
const CLOSE_SILENT = 4000;

export function wsUrl(httpUrl: string) {
  return `${httpUrl.replace(/\/+$/, "").replace(/^http/, "ws")}/api/ws`;
}

/**
 * Keeps one WebSocket open, re-authenticating with the last cursor after each
 * drop (backoff 1 s → 30 s). Messages are handled strictly in order.
 */
export class RoomConnection {
  private ws: WsLike | null = null;
  private stopped = false;
  private attempt = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private queue: Promise<void> = Promise.resolve();
  private lastFrame = Date.now();
  private watchTimer: ReturnType<typeof setInterval> | null = null;
  status: ConnectionStatus = { state: "connecting", error: null, since: Date.now() };

  constructor(
    private readonly url: string,
    private readonly token: string,
    private readonly h: ConnectionHandlers,
    private readonly WsImpl: new (url: string) => WsLike = (globalThis as unknown as { WebSocket: new (url: string) => WsLike }).WebSocket,
  ) {}

  start() {
    this.stopped = false;
    this.open();
    return this;
  }

  stop() {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.dropSocket(this.ws);
    this.setStatus("stopped", null);
  }

  /** Resolves when every received message so far has been handled. */
  idle() {
    return this.queue;
  }

  private setStatus(state: ConnectionStatus["state"], error: string | null) {
    if (this.status.state !== state || this.status.error !== error) this.status = { state, error, since: Date.now() };
    this.h.onStatus?.(this.status);
  }

  private stopWatchdog() {
    if (this.watchTimer) clearInterval(this.watchTimer);
    this.watchTimer = null;
  }

  /** Forget a socket and close it; no further callbacks of it are handled. */
  private dropSocket(ws: WsLike | null, code = 1000, reason = "stop") {
    this.stopWatchdog();
    if (this.ws === ws) this.ws = null;
    if (!ws) return;
    ws.onclose = ws.onmessage = ws.onerror = null;
    try {
      ws.close(code, reason);
    } catch {
      /* already dead */
    }
  }

  /**
   * A network that drops without a close frame (sleep, Wi-Fi switch) leaves the socket
   * "open" forever: no events arrive, yet the status says online. Silence longer than
   * staleMs means the socket is dead.
   */
  private watchdog(ws: WsLike) {
    this.stopWatchdog();
    const stale = this.h.staleMs ?? DEFAULT_STALE_MS;
    this.lastFrame = Date.now();
    this.watchTimer = setInterval(
      () => {
        if (this.ws !== ws || Date.now() - this.lastFrame <= stale) return;
        this.dropSocket(ws, CLOSE_SILENT, "silent");
        this.retry(`no data from the server for ${Math.round(stale / 1000)} s`);
      },
      Math.max(WATCHDOG_MIN_TICK_MS, Math.min(stale / 3, WATCHDOG_MAX_TICK_MS)),
    );
  }

  /** Run fn after every message received so far has been handled, and before the next ones (same order as events). */
  run<T>(fn: () => T | Promise<T>): Promise<T> {
    const result = this.queue.then(fn);
    this.queue = result.then(
      () => {},
      () => {},
    );
    return result;
  }

  private enqueue(fn: () => void | Promise<void>) {
    this.queue = this.queue.then(fn).catch((e) => this.h.log?.(`handler failed: ${e instanceof Error ? e.message : String(e)}`));
  }

  private open() {
    if (this.stopped) return;
    if (!this.WsImpl) {
      this.setStatus("offline", "WebSocket is not available in this runtime");
      return;
    }
    this.setStatus("connecting", this.status.error);
    let ws: WsLike;
    try {
      ws = new this.WsImpl(wsUrl(this.url));
    } catch (e) {
      this.retry(e instanceof Error ? e.message : String(e));
      return;
    }
    this.ws = ws;
    ws.onopen = () => ws.send(JSON.stringify({ type: "auth", token: this.token, since: this.h.cursor() }));
    this.watchdog(ws);
    ws.onmessage = (ev) => {
      this.lastFrame = Date.now();
      let raw: unknown;
      try {
        raw = JSON.parse(typeof ev.data === "string" ? ev.data : new TextDecoder().decode(ev.data as ArrayBuffer));
      } catch {
        return;
      }
      const parsed = wsMessage.safeParse(raw);
      if (!parsed.success) return; // a newer server's message type
      const msg = parsed.data;
      switch (msg.type) {
        case "ready":
          this.attempt = 0;
          this.setStatus("online", null);
          this.enqueue(() => this.h.onReady?.(msg));
          break;
        case "event": {
          const e = parseEvent(msg.event);
          if (e) this.enqueue(() => this.h.onEvent(e));
          break;
        }
        case "invocations":
          this.enqueue(() => this.h.onInvocations(msg.invocations));
          break;
        case "presence":
          this.h.onPresence?.(msg.online);
          break;
        case "reset":
          this.enqueue(() => this.h.onReset?.());
          break;
      }
    };
    ws.onclose = (ev) => {
      if (this.ws !== ws) return;
      this.dropSocket(ws);
      if (ev.code === 4001) {
        // unauthorized, revoked or rotated: retrying fast would only hammer the server
        this.retry(`server closed the connection: ${ev.reason || "unauthorized"}`, 60_000);
        return;
      }
      this.retry(ev.reason || `closed (${ev.code})`);
    };
    ws.onerror = () => {
      /* onclose follows */
    };
  }

  private retry(error: string, minDelay = 0) {
    if (this.stopped) return;
    this.setStatus("offline", error);
    const delay = Math.max(minDelay, Math.min(30_000, (this.h.backoffMs ?? 1000) * 2 ** this.attempt++));
    this.h.log?.(`room connection lost (${error}), retry in ${Math.round(delay / 1000)} s`);
    this.timer = setTimeout(() => this.open(), delay);
  }
}
