// Room client: REST calls and a self-healing WebSocket with cursor catch-up.
// Runs in bb's plugin server (Node) and in Bun (tests, the e2e second member).

export type Member = { id: string; name: string; created_at: number; revoked_at: number | null; is_admin: number };
export type MemberRow = { id: string; name: string; revoked: boolean; online: boolean };
export type Agent = { id: string; handle: string; owner_id: string; title: string; policy: "all" | "owner"; created_at: number; removed_at: number | null };
export type Channel = { id: string; name: string; topic: string; created_at: number; agent_ids: string[] };
export type FileMeta = { id: string; sha256: string; name: string; mime: string; size: number; uploader_id: string; created_at: number };
export type Message = {
  id: number;
  channel_id: string;
  root_id: number | null;
  author_kind: "member" | "agent";
  author_id: string;
  text: string;
  mentions: string[];
  files: FileMeta[];
  invocation_id: string | null;
  created_at: number;
};
export type InvocationStatus = "queued" | "delivered" | "running" | "done" | "failed";
export type Invocation = {
  id: string;
  agent_id: string;
  owner_id: string;
  channel_id: string;
  root_id: number;
  message_id: number;
  requested_by_kind: "member" | "agent";
  requested_by_id: string;
  depth: number;
  status: InvocationStatus;
  error: string | null;
  created_at: number;
  updated_at: number;
};
export type RoomEvent = { id: number; type: string; payload: unknown; created_at: number };
export type ServerInfo = { version: string; minPluginVersion: string };
export type RoomState = { me: Member; server: ServerInfo; channels: Channel[]; members: MemberRow[]; agents: Agent[]; last_event_id: number };
export type PostInput = { channel: string; text: string; root_id?: number | null; file_ids?: string[]; as_agent?: string | null; invocation_id?: string | null };
export type PostResult = { message: Message; invocations: Invocation[]; skipped: { handle: string; reason: string }[] };

export class RoomHttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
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

  private async call<T>(method: string, path: string, body?: unknown, raw?: { bytes: Uint8Array; name: string; mime: string }): Promise<T> {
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
    return data as T;
  }

  me() {
    return this.call<{ me: Member; server: ServerInfo }>("GET", "/api/me");
  }
  state() {
    return this.call<RoomState>("GET", "/api/state");
  }
  events(since: number, limit = 500) {
    return this.call<{ events: RoomEvent[]; more: boolean; last_event_id: number }>("GET", `/api/events?since=${since}&limit=${limit}`);
  }
  messages(channel: string, opts: { before?: number; limit?: number; replies?: boolean } = {}) {
    const q = new URLSearchParams({ channel });
    if (opts.before) q.set("before", String(opts.before));
    if (opts.limit) q.set("limit", String(opts.limit));
    if (opts.replies) q.set("replies", "1");
    return this.call<{ messages: Message[] }>("GET", `/api/messages?${q}`);
  }
  thread(rootId: number) {
    return this.call<{ messages: Message[]; invocations: Invocation[] }>("GET", `/api/threads/${rootId}`);
  }
  post(input: PostInput) {
    return this.call<PostResult>("POST", "/api/messages", input);
  }
  upload(bytes: Uint8Array, name: string, mime: string) {
    return this.call<{ file: FileMeta }>("POST", "/api/files", undefined, { bytes, name, mime });
  }
  async download(fileId: string): Promise<Uint8Array> {
    const res = await this.fetchImpl(`${this.url}/api/files/${fileId}`, { headers: { authorization: `Bearer ${this.token}` }, signal: AbortSignal.timeout(120_000) });
    if (!res.ok) throw new RoomHttpError(res.status, `download ${fileId}: HTTP ${res.status}`);
    return new Uint8Array(await res.arrayBuffer());
  }
  addAgent(handle: string, title = "") {
    return this.call<{ agent: Agent }>("POST", "/api/agents", { handle, title });
  }
  updateAgent(handle: string, patch: { title?: string; policy?: "all" | "owner" }) {
    return this.call<{ agent: Agent }>("PATCH", `/api/agents/${encodeURIComponent(handle)}`, patch);
  }
  removeAgent(handle: string) {
    return this.call<{ agent: Agent }>("DELETE", `/api/agents/${encodeURIComponent(handle)}`);
  }
  setChannelAgent(channel: string, handle: string, present: boolean) {
    return this.call<{ channel: Channel }>(present ? "PUT" : "DELETE", `/api/channels/${encodeURIComponent(channel)}/agents/${encodeURIComponent(handle)}`);
  }
  pending() {
    return this.call<{ invocations: Invocation[] }>("GET", "/api/invocations/pending");
  }
  invocations() {
    return this.call<{ invocations: Invocation[] }>("GET", "/api/invocations");
  }
  claim(id: string) {
    return this.call<{ invocation: Invocation; claimed: boolean }>("POST", `/api/invocations/${id}/claim`);
  }
  setStatus(id: string, status: InvocationStatus, error?: string | null) {
    return this.call<{ invocation: Invocation }>("POST", `/api/invocations/${id}/status`, { status, error: error ?? null });
  }
}

export type ConnectionHandlers = {
  /** Last applied event id; replay starts after it. */
  cursor: () => number;
  onEvent: (e: RoomEvent) => void | Promise<void>;
  onInvocations: (items: Invocation[]) => void | Promise<void>;
  onPresence?: (online: string[]) => void;
  onReady?: (info: { me: Member; server: ServerInfo; last_event_id: number }) => void;
  /** The server could not replay everything; reload state from REST. */
  onReset?: () => void | Promise<void>;
  onStatus?: (s: ConnectionStatus) => void;
  log?: (s: string) => void;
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

export function wsUrl(httpUrl: string) {
  return `${httpUrl.replace(/\/+$/, "").replace(/^http/, "ws")}/api/ws`;
}

/**
 * Keeps one WebSocket open, re-authenticating with the last cursor after each
 * drop (backoff 1 s → 30 s). Events are handled strictly in order.
 */
export class RoomConnection {
  private ws: WsLike | null = null;
  private stopped = false;
  private attempt = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private queue: Promise<void> = Promise.resolve();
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
    this.ws?.close(1000, "stop");
    this.ws = null;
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
    ws.onmessage = (ev) => {
      let msg: { type: string; [k: string]: unknown };
      try {
        msg = JSON.parse(typeof ev.data === "string" ? ev.data : new TextDecoder().decode(ev.data as ArrayBuffer));
      } catch {
        return;
      }
      switch (msg.type) {
        case "ready":
          this.attempt = 0;
          this.setStatus("online", null);
          this.h.onReady?.(msg as never);
          break;
        case "event":
          this.enqueue(() => this.h.onEvent(msg.event as RoomEvent));
          break;
        case "invocations":
          this.enqueue(() => this.h.onInvocations(msg.invocations as Invocation[]));
          break;
        case "presence":
          this.h.onPresence?.(msg.online as string[]);
          break;
        case "reset":
          this.enqueue(() => this.h.onReset?.());
          break;
      }
    };
    ws.onclose = (ev) => {
      if (this.ws !== ws) return;
      this.ws = null;
      if (ev.code === 4001) {
        // unauthorized or revoked: retrying fast would only hammer the server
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
    const delay = Math.max(minDelay, Math.min(30_000, 1000 * 2 ** this.attempt++));
    this.h.log?.(`room connection lost (${error}), retry in ${Math.round(delay / 1000)} s`);
    this.timer = setTimeout(() => this.open(), delay);
  }
}
