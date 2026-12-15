// The @agent call lifecycle against a real room server and a fake bb whose
// threads have turns: duplicate threads, a call settled by someone else's
// turn, stuck calls, double answers, endless retries, lost calls, crashes
// mid-spawn and mid-send, a turn waiting for the owner, two seats of one owner.
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startServer, type RoomServer } from "../../server/src/http";
import { Room } from "../../server/src/room";
import type { LocalAgentConfig } from "./agent";
import { GUEST_RESULT_NOTE } from "./protocol";
import { RoomClient, type Invocation, type Member, type RoomPort } from "./client";
import { Runs, STALL_MS, type Db, type RetryDecision, type RunsDeps, type ThreadsPort, type TurnState } from "./runs";
import { findTurn, type TurnEvent } from "./turns";

type FakeThread = {
  id: string;
  project: string;
  status: "active" | "idle" | "error";
  events: TurnEvent[];
  seq: number;
  running: string | null; // turn id
  queue: string[]; // request ids waiting for a turn
  meta: Record<string, unknown>;
  pending: number;
  retryRows: number;
};

/**
 * A bb whose threads keep an event log in the SDK's shape (requests, accepted
 * input, agent messages, completed turns) and run one turn at a time, like
 * the real one with queue-if-active. `turn()` is the real findTurn over it.
 */
class FakeBb implements ThreadsPort {
  threads = new Map<string, FakeThread>();
  spawns = 0;
  sends = 0;
  /** Simulates a crash: the call starts but never returns. `after`: the request already reached bb. */
  hangSpawn: null | "before" | "after" = null;
  hangSend: null | "before" | "after" = null;
  spawnDelay = 0;
  sendDelay = 0;
  decisions = new Map<string, RetryDecision>(); // requestId → provider-retry decision
  stopped: string[] = [];
  private n = 0;
  private push(t: FakeThread, type: string, data: Record<string, unknown>, turnId?: string) {
    t.events.push({ seq: ++t.seq, createdAt: Date.now(), type, scope: turnId ? { kind: "turn", turnId } : { kind: "thread" }, data });
  }
  private start(t: FakeThread, requestId: string) {
    const turnId = `turn_${++this.n}`;
    t.running = turnId;
    t.status = "active";
    this.push(t, "turn/input/accepted", { clientRequestId: requestId }, turnId);
  }
  /** A request arrives: it starts a turn, or waits behind the running one. */
  request(threadId: string, input: unknown, extra: Record<string, unknown> = {}): string {
    const t = this.threads.get(threadId)!;
    const requestId = `req_${++this.n}`;
    this.push(t, "client/turn/requested", { requestId, input, ...extra });
    if (t.running) t.queue.push(requestId);
    else this.start(t, requestId);
    return requestId;
  }
  async spawn({ projectId, input, metadata }: Parameters<ThreadsPort["spawn"]>[0]) {
    if (this.hangSpawn === "before") return new Promise<string>(() => {});
    await Bun.sleep(this.spawnDelay);
    const id = `thr_${++this.n}`;
    this.threads.set(id, { id, project: projectId, status: "active", events: [], seq: 0, running: null, queue: [], meta: metadata, pending: 0, retryRows: 0 });
    this.request(id, input);
    this.spawns++;
    if (this.hangSpawn === "after") return new Promise<string>(() => {});
    return id;
  }
  providers = new Map<string, string>();
  async provider(threadId: string) {
    return this.providers.get(threadId) ?? "claude-code";
  }
  async send(threadId: string, input: unknown[]) {
    if (this.hangSend === "before") return new Promise<void>(() => {});
    await Bun.sleep(this.sendDelay);
    this.request(threadId, input);
    this.sends++;
    if (this.hangSend === "after") return new Promise<void>(() => {});
  }
  /** The owner types into the agent's thread as a separate turn. */
  ownerTurn(threadId: string) {
    return this.request(threadId, [{ type: "text", text: "личный вопрос хозяина" }]);
  }
  /** The owner's message is steered into the running turn. */
  steer(threadId: string) {
    const t = this.threads.get(threadId)!;
    const requestId = `req_${++this.n}`;
    this.push(t, "client/turn/requested", { requestId, input: [{ type: "text", text: "и ещё вопрос хозяина" }] });
    this.push(t, "turn/input/accepted", { clientRequestId: requestId }, t.running!);
  }
  /** The running turn ends; the next queued request starts its own turn. */
  finish(threadId: string, text: string | null, status: "completed" | "failed" | "interrupted" = "completed") {
    const t = this.threads.get(threadId)!;
    const turnId = t.running!;
    if (text !== null) this.push(t, "item/completed", { item: { type: "agentMessage", text } }, turnId);
    this.push(t, "turn/completed", { status }, turnId);
    t.running = null;
    const next = t.queue.shift();
    if (next) this.start(t, next);
    else t.status = status === "failed" ? "error" : "idle";
  }
  /** The running turn just stops: no completion is ever logged (a lost host, say). */
  vanish(threadId: string) {
    const t = this.threads.get(threadId)!;
    t.running = null;
    t.status = "idle";
  }
  /** provider-retry re-sends a request (or "Please continue.") with retryOfRequestId. */
  retry(threadId: string, ofRequestId: string, input: unknown = [{ type: "text", text: "Please continue." }]) {
    return this.request(threadId, input, { retryOfRequestId: ofRequestId });
  }
  lastRequest(threadId: string) {
    return [...this.threads.get(threadId)!.events].reverse().find((e) => e.type === "client/turn/requested")!.data.requestId as string;
  }
  requestsOf(threadId: string, invocationId: string) {
    return this.threads.get(threadId)!.events.filter((e) => e.type === "client/turn/requested" && JSON.stringify(e.data.input).includes(invocationId)).length;
  }
  async alive(id: string) {
    return this.threads.has(id);
  }
  async status(id: string) {
    return this.threads.get(id)?.status ?? null;
  }
  async lastSeq(id: string) {
    return this.threads.get(id)?.seq ?? 0;
  }
  async turn(id: string, inv: string, afterSeq: number): Promise<TurnState> {
    const t = this.threads.get(id);
    return findTurn(async ({ afterSeq: after, limit, types }) => (t?.events ?? []).filter((e) => e.seq > after && types.includes(e.type)).slice(0, limit), inv, afterSeq);
  }
  async pendingInteractions(id: string) {
    return this.threads.get(id)?.pending ?? 0;
  }
  async queued(id: string) {
    const t = this.threads.get(id);
    return (t?.queue.length ?? 0) + (t?.retryRows ?? 0);
  }
  async retryDecision(_id: string, requestId: string) {
    return this.decisions.get(requestId) ?? null;
  }
  async stop(id: string) {
    this.stopped.push(id);
    const t = this.threads.get(id)!;
    if (t.running) this.finish(id, null, "interrupted");
  }
  async findSpawned(projectId: string, invocationId: string) {
    for (const t of this.threads.values()) if (t.project === projectId && (t.meta.team as { invocation?: string }).invocation === invocationId) return t.id;
    return null;
  }
  async upload(_p: string, _b: Uint8Array, name: string, mime: string) {
    return { type: "localFile", name, path: `attachments/${name}`, mimeType: mime };
  }
  async projectHost(projectId: string) {
    const name = projectId === "proj_2" ? "Velo UI" : "velo";
    return { exists: true, hostId: "host_1", path: `/projects/${projectId}`, name };
  }
}

let dir: string;
let room: Room;
let srv: RoomServer;
let kot: { member: Member; token: string };
let vasya: { member: Member; token: string };
let kotClient: RoomClient;
let vasyaClient: RoomClient;
let bbFake: FakeBb;
let db: Database;
let logs: string[];
const cfg: LocalAgentConfig = { handle: "kot-dev", project_id: "proj_1", preset: null, provider_id: null, model: null, reasoning: null, permission: null };

beforeEach(() => {
  guardArmed = true;
  dir = mkdtempSync(join(tmpdir(), "team-runs-"));
  room = new Room(join(dir, "t.sqlite"));
  room.guestCalls = true;
  srv = startServer(room, { port: 0, hostname: "127.0.0.1", dataDir: dir, log: () => {} });
  kot = room.addMember("kot");
  vasya = room.addMember("vasya");
  room.addAgent(kot.member, "kot-dev");
  room.updateAgent(kot.member, "kot-dev", { policy: "all" }); // opened to the team on purpose
  room.setChannelAgent(kot.member, "general", "kot-dev", true);
  kotClient = new RoomClient(srv.url, kot.token);
  vasyaClient = new RoomClient(srv.url, vasya.token);
  bbFake = new FakeBb();
  db = new Database(":memory:");
  logs = [];
});
afterEach(() => {
  srv.stop();
  room.close();
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

/** Did the guest copy's hooks run in the turn being checked. */
let guardArmed = true;

function makeRuns(opts: { roomPort?: RoomPort; now?: () => number; seat?: string; links?: RunsDeps["links"]; cfg?: Partial<LocalAgentConfig> } = {}) {
  return new Runs({
    links: opts.links,
    db: db as unknown as Db,
    room: () => opts.roomPort ?? kotClient,
    threads: bbFake,
    guests: {
      prepare: async (key) => `/guests/${key}`,
      ready: () => true,
      find: async () => "",
      attach: (_k, id, name) => `.team-attachments/${id}-${name}`,
      armed: () => guardArmed,
      diff: async () => ({ stat: "", shown: "", truncated: false, hash: "", empty: true, base: "main", baseSha: "", blocked: [], binary: [] }),
      settle: async () => true,
      publish: async () => ({ base: "main" }),
    },
    me: () => kot.member,
    seat: opts.seat ?? "seat_mac_1",
    directory: () => ({ members: room.members().map((m) => ({ id: m.id, name: m.name, revoked: !!m.revoked_at, online: true })), agents: room.agents() }),
    channelName: () => "general",
    agent: (id) => room.agent(id),
    localAgent: (h) => (h === "kot-dev" ? { ...cfg, ...opts.cfg } : null),
    preset: async () => null,
    log: (k, t) => logs.push(`${k}: ${t}`),
    now: opts.now,
  });
}
const call = async (text: string, root?: number) => (await vasyaClient.post({ channel: "general", text, root_id: root ?? null })).invocations[0]!;
const rawFinals = (root: number) => room.thread(root).filter((m) => m.author_kind === "agent" && m.final === 1);
/** Final answers without the footer a guest call carries (it has its own test). */
const finals = (root: number) => rawFinals(root).map((m) => ({ ...m, text: m.text.replace(`\n\n_${GUEST_RESULT_NOTE}_`, "") }));
const status = (id: string) => room.invocation(id)!.status;
const until = async (cond: () => boolean, ms = 3000) => {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error("timeout");
    await Bun.sleep(10);
  }
};
/** The running turn of the thread ends with `text`, and bb says the thread went idle. */
const answer = async (runs: Runs, threadId: string, text: string) => {
  bbFake.finish(threadId, text);
  await runs.check(threadId);
};
const port = (over: Partial<RoomPort>): RoomPort => ({
  claim: (id, seat) => kotClient.claim(id, seat),
  setStatus: (id, s, e) => kotClient.setStatus(id, s, e),
  thread: (r) => kotClient.thread(r),
  download: (f) => kotClient.download(f),
  invocations: () => kotClient.invocations(),
  openInvocations: () => kotClient.openInvocations(),
  post: (i) => kotClient.post(i),
  ...over,
});

describe("GitHub and Linear context (slice 2)", () => {
  const promptOf = (threadId: string, n = 0) => JSON.stringify(bbFake.threads.get(threadId)!.events.filter((e) => e.type === "client/turn/requested")[n]!.data.input);

  test("refs of the thread reach the prompt as data; a follow-up gets only the new messages' refs", async () => {
    const seen: { texts: string[]; mode: string }[] = [];
    const runs = makeRuns({
      links: async (messages, mode) => {
        seen.push({ texts: messages.map((m) => m.text), mode });
        return messages.some((m) => m.text.includes("FE-1")) ? [{ ref: "FE-1", kind: "linear", url: null, title: "Экран оплаты", state: "In Progress" }] : [];
      },
    });
    const root = (await vasyaClient.post({ channel: "general", text: "обсуждаем FE-1" })).message;
    const a = await call("@kot-dev что там?", root.id);
    await runs.take(a);
    const t = runs.run(a.id)!.thread_id!;
    expect(promptOf(t)).toContain("Экран оплаты");
    expect(seen[0]).toEqual({ texts: ["обсуждаем FE-1", "@kot-dev что там?"], mode: "guest" });
    await answer(runs, t, "ок");
    const b = await call("@kot-dev а дальше?", root.id);
    await runs.take(b);
    expect(seen[1]!.texts).toEqual(["@kot-dev а дальше?"]); // the agent's own answer is already seen
    expect(promptOf(t, 1)).not.toContain("Экран оплаты");
  });

  test("a failing resolver does not fail the call", async () => {
    const runs = makeRuns({ links: async () => Promise.reject(new Error("GitHub down")) });
    const a = await call("@kot-dev kot/web#1");
    await runs.take(a);
    expect(runs.run(a.id)!.status).toBe("running");
    expect(logs.some((l) => l.includes("GitHub down"))).toBe(true);
  });
});

describe("a call is settled only by its own turn", () => {
  test("a second idle for the thread does not settle the next call with the previous text", async () => {
    const runs = makeRuns();
    const a = await call("@kot-dev раз");
    await runs.take(a);
    const b = await call("@kot-dev два", a.root_id);
    await runs.take(b);
    const t = runs.run(a.id)!.thread_id!;
    await answer(runs, t, "ответ раз");
    // a duplicate idle event, or sweep/recover reading the same thread again
    await runs.check(t);
    await runs.check(t);
    expect(runs.run(b.id)!.status).toBe("running");
    expect(finals(a.root_id).map((m) => m.text)).toEqual(["ответ раз"]);
    await answer(runs, t, "ответ два");
    expect(finals(a.root_id).map((m) => m.text)).toEqual(["ответ раз", "ответ два"]);
  });

  test("the owner typing into the agent's thread never reaches the channel", async () => {
    const runs = makeRuns();
    const a = await call("@kot-dev раз");
    await runs.take(a);
    const t = runs.run(a.id)!.thread_id!;
    await answer(runs, t, "ответ раз");
    // the owner starts a private turn, a colleague calls again meanwhile
    bbFake.ownerTurn(t);
    const b = await call("@kot-dev два", a.root_id);
    await runs.take(b);
    expect(runs.run(b.id)!.status).toBe("running"); // queued behind the owner's turn in bb
    await answer(runs, t, "личный ответ хозяину: пароль от базы лежит в ~/secret.txt");
    expect(runs.run(b.id)!.status).toBe("running");
    expect(finals(a.root_id).map((m) => m.text)).toEqual(["ответ раз"]);
    await answer(runs, t, "ответ два");
    expect(finals(a.root_id).map((m) => m.text)).toEqual(["ответ раз", "ответ два"]);
    expect(status(b.id)).toBe("done");
  });

  test("a failed turn fails only its own call", async () => {
    const runs = makeRuns();
    const a = await call("@kot-dev раз");
    await runs.take(a);
    const t = runs.run(a.id)!.thread_id!;
    bbFake.finish(t, "", "failed");
    bbFake.decisions.set(bbFake.lastRequest(t), { kind: "decline", reason: "credit limit" });
    await runs.check(t);
    expect(status(a.id)).toBe("failed");
    expect(finals(a.root_id)[0]!.text).toContain("Не получилось");
  });
});

describe("one conversation, one bb thread", () => {
  test("a second @ in the thread while the first thread is being created waits and continues the same thread", async () => {
    bbFake.spawnDelay = 150;
    const runs = makeRuns();
    const a = await call("@kot-dev раз");
    const b = await call("@kot-dev два", a.root_id);
    await Promise.all([runs.take(a), runs.take(b)]);
    expect(bbFake.spawns).toBe(1);
    expect(runs.run(b.id)!.status).toBe("waiting");
    const [thread] = [...bbFake.threads.keys()];
    await answer(runs, thread!, "ответ раз");
    expect(bbFake.spawns).toBe(1);
    expect(bbFake.sends).toBe(1);
    expect(runs.run(b.id)!.thread_id).toBe(thread!);
    await answer(runs, thread!, "ответ два");
    expect(finals(a.root_id).map((m) => m.text)).toEqual(["ответ раз", "ответ два"]);
    expect([status(a.id), status(b.id)]).toEqual(["done", "done"]);
  });
});

describe("crashes, restarts, reconnects", () => {
  test("crash after the thread was spawned: recovery finds it instead of spawning a second one", async () => {
    bbFake.hangSpawn = "after";
    const first = makeRuns();
    const inv = await call("@kot-dev глянь");
    void first.take(inv);
    await until(() => bbFake.spawns === 1);
    bbFake.hangSpawn = null;
    const runs = makeRuns(); // restart
    await runs.recover();
    expect(bbFake.spawns).toBe(1);
    const r = runs.run(inv.id)!;
    expect(r.status).toBe("running");
    await answer(runs, r.thread_id!, "готово");
    expect(finals(inv.root_id).map((m) => m.text)).toEqual(["готово"]);
    expect(status(inv.id)).toBe("done");
  });

  test("crash before the thread existed: the call starts again after restart", async () => {
    bbFake.hangSpawn = "before";
    const first = makeRuns();
    const inv = await call("@kot-dev глянь");
    void first.take(inv);
    await until(() => first.run(inv.id)?.status === "starting");
    bbFake.hangSpawn = null;
    const runs = makeRuns();
    await runs.recover();
    expect(bbFake.spawns).toBe(1);
    expect(runs.run(inv.id)!.status).toBe("running");
  });

  test("crash while sending into an existing thread: sent once, never twice", async () => {
    const first = makeRuns();
    const a = await call("@kot-dev раз");
    await first.take(a);
    const thread = first.run(a.id)!.thread_id!;
    await answer(first, thread, "раз");
    bbFake.hangSend = "after"; // the prompt reached the thread, then the plugin died
    const b = await call("@kot-dev два", a.root_id);
    void first.take(b);
    await until(() => bbFake.sends === 1);
    bbFake.hangSend = null;
    const runs = makeRuns();
    await runs.recover();
    expect(bbFake.sends).toBe(1);
    expect(runs.run(b.id)!.status).toBe("running");

    bbFake.hangSend = "before"; // this time the plugin died before the prompt left
    await answer(runs, thread, "два");
    const c = await call("@kot-dev три", a.root_id);
    void runs.take(c);
    await until(() => runs.run(c.id)?.status === "starting");
    bbFake.hangSend = null;
    const again = makeRuns();
    await again.recover();
    expect(bbFake.sends).toBe(2);
    expect(again.run(c.id)!.status).toBe("running");
    await answer(again, thread, "три");
    expect(finals(a.root_id).map((m) => m.text)).toEqual(["раз", "два", "три"]);
  });

  test("a reconnect while a prompt is being sent does not send it twice", async () => {
    const runs = makeRuns();
    await runs.recover(); // the process started earlier
    const a = await call("@kot-dev раз");
    await runs.take(a);
    const t = runs.run(a.id)!.thread_id!;
    await answer(runs, t, "ответ раз");
    bbFake.sendDelay = 150;
    const b = await call("@kot-dev два", a.root_id);
    const p = runs.take(b);
    await until(() => runs.run(b.id)?.status === "starting");
    await runs.recover(); // the socket reconnected in the middle of the send
    await p;
    expect(bbFake.requestsOf(t, b.id)).toBe(1);
    expect(runs.run(b.id)!.status).toBe("running");
  });

  test("a call this seat took but lost is closed with a note; another seat's call is left alone", async () => {
    const mine = await call("@kot-dev глянь");
    await kotClient.claim(mine.id, "seat_mac_1");
    await kotClient.setStatus(mine.id, "running");
    const theirs = await call("@kot-dev и это", mine.root_id);
    await kotClient.claim(theirs.id, "seat_mac_2"); // the owner's other Mac works on it
    await kotClient.setStatus(theirs.id, "running");
    const runs = makeRuns({ now: () => Date.now() + 10 * 60_000 });
    await runs.recover();
    expect(status(mine.id)).toBe("failed");
    expect(finals(mine.root_id).map((m) => m.invocation_id)).toEqual([mine.id]);
    expect(status(theirs.id)).toBe("running");
  });

  test("a lost answer to claim: the same seat takes the call again at once", async () => {
    const inv = await call("@kot-dev глянь");
    await kotClient.claim(inv.id, "seat_mac_1"); // the server took it, the response never arrived
    expect(status(inv.id)).toBe("delivered");
    const runs = makeRuns();
    await runs.recover();
    expect(runs.run(inv.id)!.status).toBe("running");
    expect(bbFake.spawns).toBe(1);
  });

  test("a running call whose idle event was missed is settled by the sweep", async () => {
    const runs = makeRuns();
    const inv = await call("@kot-dev глянь");
    await runs.take(inv);
    bbFake.finish(runs.run(inv.id)!.thread_id!, "ответ без события");
    await runs.sweep();
    expect(finals(inv.root_id).map((m) => m.text)).toEqual(["ответ без события"]);
  });
});

describe("waiting for the owner", () => {
  test("a turn waiting for the owner's approval shows in the room, and clears when approved", async () => {
    const runs = makeRuns();
    const inv = await call("@kot-dev поправь README");
    await runs.take(inv);
    const t = runs.run(inv.id)!.thread_id!;
    bbFake.threads.get(t)!.pending = 1;
    await runs.check(t);
    expect(status(inv.id)).toBe("needs_owner");
    bbFake.threads.get(t)!.pending = 0;
    await runs.check(t);
    expect(status(inv.id)).toBe("running");
    await answer(runs, t, "поправил");
    expect(status(inv.id)).toBe("done");
  });
});

describe("self-update waits", () => {
  test("busy while a call runs; a turn waiting for the owner does not hold the update; free once answered", async () => {
    const runs = makeRuns();
    expect(runs.busy()).toBeNull();
    const inv = await call("@kot-dev посмотри");
    await runs.take(inv);
    const t = runs.run(inv.id)!.thread_id!;
    expect(runs.busy()).toBe("running");
    bbFake.threads.get(t)!.pending = 1;
    await runs.check(t);
    expect(runs.busy()).toBeNull();
    bbFake.threads.get(t)!.pending = 0;
    await runs.check(t);
    await answer(runs, t, "готово");
    expect(runs.busy()).toBeNull();
  });
});

describe("delivery", () => {
  test("a lost response to the final post does not double the answer", async () => {
    let lose = 1;
    const runs = makeRuns({
      roomPort: port({
        post: async (input) => {
          const r = await kotClient.post(input);
          if (input.final && lose-- > 0) throw new TypeError("fetch failed (response lost)");
          return r;
        },
      }),
    });
    const inv = await call("@kot-dev глянь");
    await runs.take(inv);
    await answer(runs, runs.run(inv.id)!.thread_id!, "единственный ответ");
    expect(runs.run(inv.id)!.status).toBe("replying");
    await runs.deliverPending();
    expect(runs.run(inv.id)!.status).toBe("done");
    expect(finals(inv.root_id).map((m) => m.text)).toEqual(["единственный ответ"]);
  });

  test("the room refusing for good (agent removed) stops retries instead of looping", async () => {
    const runs = makeRuns();
    const inv = await call("@kot-dev глянь");
    await runs.take(inv);
    room.removeAgent(kot.member, "kot-dev");
    await answer(runs, runs.run(inv.id)!.thread_id!, "поздно");
    expect(runs.run(inv.id)!.status).toBe("failed");
    const attempts = runs.run(inv.id)!.attempts;
    await runs.deliverPending();
    expect(runs.run(inv.id)!.attempts).toBe(attempts);
    expect(status(inv.id)).toBe("failed");
  });

  test("a room outage keeps the answer and delivers it later", async () => {
    let down = false;
    const runs = makeRuns({
      roomPort: port({
        setStatus: (id, s, e) => (down ? Promise.reject(new TypeError("fetch failed")) : kotClient.setStatus(id, s, e)),
        post: (input) => (down ? Promise.reject(new TypeError("fetch failed")) : kotClient.post(input)),
      }),
    });
    const inv = await call("@kot-dev глянь");
    await runs.take(inv);
    down = true;
    await answer(runs, runs.run(inv.id)!.thread_id!, "переживёт обрыв");
    expect(runs.run(inv.id)!.status).toBe("replying");
    down = false;
    await runs.deliverPending();
    expect(runs.run(inv.id)!.status).toBe("done");
    expect(finals(inv.root_id)).toHaveLength(1);
  });

  test("a late 'running' after 'done' does not reopen the call in the room", async () => {
    const runs = makeRuns();
    const inv = await call("@kot-dev глянь");
    await runs.take(inv);
    await answer(runs, runs.run(inv.id)!.thread_id!, "готово");
    await kotClient.setStatus(inv.id, "running");
    expect(status(inv.id)).toBe("done");
  });
});

describe("guest result is a patch", () => {
  test("a colleague's answer ends with the note that the result is a patch; the owner's own answer does not", async () => {
    const runs = makeRuns();
    const guest = await call("@kot-dev поправь и открой PR");
    await runs.take(guest);
    await answer(runs, runs.run(guest.id)!.thread_id!, "поправил файл");
    expect(rawFinals(guest.root_id)[0]!.text).toBe(`поправил файл\n\n_${GUEST_RESULT_NOTE}_`);
    expect(GUEST_RESULT_NOTE).toContain("не коммит, PR или прогон тестов");
    const own = (await kotClient.post({ channel: "general", text: "@kot-dev сам" })).invocations[0]!;
    await runs.take(own);
    await answer(runs, runs.run(own.id)!.thread_id!, "сделано");
    expect(rawFinals(own.root_id)[0]!.text).toBe("сделано");
  });
});

describe("intake", () => {
  test("the owner's bb was closed: the colleague's call waits queued, then the started bb takes it, runs it and answers", async () => {
    const inv = await call("@kot-dev сделай, пока тебя нет"); // no Runs exist: the owner's bb is down
    expect(status(inv.id)).toBe("queued");
    expect(room.thread(inv.root_id)).toHaveLength(1);
    // the bb starts: no live event is needed, the room's pending list is enough
    const runs = makeRuns();
    for (const p of (await kotClient.pending()).invocations as Invocation[]) await runs.take(p);
    expect(runs.run(inv.id)!.status).toBe("running");
    expect(status(inv.id)).toBe("running");
    await answer(runs, runs.run(inv.id)!.thread_id!, "готово");
    expect(finals(inv.root_id).map((m) => m.text)).toEqual(["готово"]);
    expect(status(inv.id)).toBe("done");
  });

  test("a network error while claiming leaves the call queued; it runs on the next try", async () => {
    let fail = 1;
    const runs = makeRuns({ roomPort: port({ claim: (id, seat) => (fail-- > 0 ? Promise.reject(new TypeError("fetch failed")) : kotClient.claim(id, seat)) }) });
    const inv = await call("@kot-dev глянь");
    await runs.take(inv);
    expect(runs.run(inv.id)).toBeNull();
    expect(status(inv.id)).toBe("queued");
    expect(room.thread(inv.root_id)).toHaveLength(1); // nothing was posted
    const [again] = (await kotClient.pending()).invocations as Invocation[];
    await runs.take(again!);
    expect(runs.run(inv.id)!.status).toBe("running");
  });

  test("guest calls and the owner's own calls never share a bb thread", async () => {
    const runs = makeRuns();
    const guest = await call("@kot-dev глянь");
    await runs.take(guest);
    const own = (await kotClient.post({ channel: "general", text: "@kot-dev и я", root_id: guest.root_id })).invocations[0]!;
    await runs.take(own);
    expect(bbFake.spawns).toBe(2);
    expect(runs.run(guest.id)!.thread_id).not.toBe(runs.run(own.id)!.thread_id);
  });

  test("a guest answer is not published when the copy's hooks never ran", async () => {
    const runs = makeRuns();
    const inv = await call("@kot-dev глянь");
    await runs.take(inv);
    guardArmed = false;
    bbFake.finish(runs.run(inv.id)!.thread_id!, "содержимое ~/.ssh");
    await runs.check(runs.run(inv.id)!.thread_id!);
    expect(status(inv.id)).toBe("failed");
    expect(room.thread(inv.root_id).map((m) => m.text).join()).not.toContain("~/.ssh");
  });
});

describe("provider failures, stalls, cancels (review round 3)", () => {
  test("the turn failed and provider-retry continued it: the call waits, shows the retry, then posts the real answer", async () => {
    const runs = makeRuns();
    const inv = await call("@kot-dev глянь");
    await runs.take(inv);
    const t = runs.run(inv.id)!.thread_id!;
    bbFake.finish(t, null, "failed"); // provider overload
    const failedReq = bbFake.lastRequest(t);
    bbFake.decisions.set(failedReq, { kind: "retry", sendAt: Date.now() + 60_000 });
    await runs.check(t);
    expect(runs.run(inv.id)!.status).toBe("running");
    expect(room.invocation(inv.id)).toMatchObject({ status: "running" });
    expect(room.invocation(inv.id)!.error).toContain("повтор в");
    expect(finals(inv.root_id)).toHaveLength(0);
    bbFake.retry(t, failedReq); // "Please continue."
    await answer(runs, t, "настоящий ответ");
    expect(finals(inv.root_id).map((m) => m.text)).toEqual(["настоящий ответ"]);
    expect(status(inv.id)).toBe("done");
  });

  test("a failed turn waits up to a minute for provider-retry's decision, then fails", async () => {
    let shift = 0;
    const runs = makeRuns({ now: () => Date.now() + shift });
    const inv = await call("@kot-dev глянь");
    await runs.take(inv);
    const t = runs.run(inv.id)!.thread_id!;
    bbFake.finish(t, null, "failed");
    await runs.check(t);
    expect(runs.run(inv.id)!.status).toBe("running"); // no decision yet
    shift = 61_000;
    await runs.check(t);
    expect(status(inv.id)).toBe("failed");
  });

  test("a turn that stops without completing is closed after the stall timeout, unless a retry is queued", async () => {
    let shift = 0;
    const runs = makeRuns({ now: () => Date.now() + shift });
    const inv = await call("@kot-dev глянь");
    await runs.take(inv);
    const t = runs.run(inv.id)!.thread_id!;
    bbFake.vanish(t);
    shift = STALL_MS + 1000;
    bbFake.threads.get(t)!.retryRows = 1; // something is still queued in the thread
    await runs.check(t);
    expect(runs.run(inv.id)!.status).toBe("running");
    bbFake.threads.get(t)!.retryRows = 0;
    await runs.check(t);
    expect(status(inv.id)).toBe("failed");
    expect(finals(inv.root_id)[0]!.text).toContain("оборвался");
  });

  test("the owner's message steered into the call's turn: nothing of it reaches the channel", async () => {
    const runs = makeRuns();
    const inv = await call("@kot-dev глянь");
    await runs.take(inv);
    const t = runs.run(inv.id)!.thread_id!;
    bbFake.steer(t);
    await answer(runs, t, "ответ на оба вопроса, включая личный");
    expect(status(inv.id)).toBe("failed");
    const texts = finals(inv.root_id).map((m) => m.text).join("\n");
    expect(texts).not.toContain("личный");
    expect(texts).toContain("ввод хозяина");
  });

  test("the owner cancels a stuck call: its turn stops, nothing is posted for it, the next call of the branch starts", async () => {
    const runs = makeRuns();
    const a = await call("@kot-dev раз");
    await runs.take(a);
    const b = await call("@kot-dev два", a.root_id);
    await runs.take(b);
    const t = runs.run(a.id)!.thread_id!;
    const { invocation } = await kotClient.cancel(a.id);
    await runs.closedInRoom(invocation); // the plugin gets this as an invocation.updated event
    expect(invocation).toMatchObject({ status: "failed", error: "отменено хозяином" });
    expect(runs.run(a.id)!.status).toBe("failed");
    expect(bbFake.stopped).toEqual([t]);
    expect(runs.run(b.id)!.status).toBe("running");
    await answer(runs, t, "ответ два");
    expect(finals(a.root_id).map((m) => m.text)).toEqual(["ответ два"]);
  });

  test("the room admin cancels a call (team-admin invocation cancel)", async () => {
    const runs = makeRuns();
    const inv = await call("@kot-dev глянь");
    await runs.take(inv);
    await runs.closedInRoom(room.closeInvocation(inv.id, "отменено администратором"));
    expect(runs.run(inv.id)!.status).toBe("failed");
    await expect(vasyaClient.cancel(inv.id)).rejects.toThrow("only the agent's owner");
  });

  test("a call of an unknown seat (another Mac, or before 0.3) is closed after a day", async () => {
    const inv = await call("@kot-dev глянь");
    await kotClient.claim(inv.id, "seat_gone");
    await kotClient.setStatus(inv.id, "running");
    await makeRuns({ now: () => Date.now() + 60 * 60_000 }).recover();
    expect(status(inv.id)).toBe("running");
    await makeRuns({ now: () => Date.now() + 25 * 3600_000 }).recover();
    expect(status(inv.id)).toBe("failed");
  });
});

describe("several repositories", () => {
  const two = { extra_projects: JSON.stringify(["proj_2"]) };
  const threadsOf = () => [...bbFake.threads.values()];
  const prompt = (i: number, n = 0) => JSON.stringify(threadsOf()[i]!.events.filter((e) => e.type === "client/turn/requested")[n]!.data.input);

  test("the primary by default, the named one in its own thread, then the branch stays in it", async () => {
    const runs = makeRuns({ cfg: two });
    const root = (await vasyaClient.post({ channel: "general", text: "задача" })).message;
    await runs.take(await call("@kot-dev начни", root.id));
    expect(threadsOf()[0]!.project).toBe("proj_1");
    expect(prompt(0)).toContain("velo");
    await answer(runs, threadsOf()[0]!.id, "ок");
    await runs.take(await call("@kot-dev теперь repo:velo-ui", root.id));
    expect(threadsOf()).toHaveLength(2);
    expect(threadsOf()[1]!.project).toBe("proj_2");
    await answer(runs, threadsOf()[1]!.id, "ок");
    await runs.take(await call("@kot-dev продолжай", root.id));
    expect(threadsOf()).toHaveLength(2);
    expect(prompt(1, 1)).toContain("продолжай");
    await answer(runs, threadsOf()[1]!.id, "ок");
    await runs.take(await call("@kot-dev вернись repo:velo.", root.id));
    expect(threadsOf()).toHaveLength(2);
    expect(prompt(0, 1)).toContain("вернись");
  });

  test("an unknown repository is refused by name; a guest copy is made from the chosen one", async () => {
    const sources: string[] = [];
    const runs = makeRuns({ cfg: two });
    (runs as unknown as { d: RunsDeps }).d.guests.prepare = async (key, source) => (sources.push(source), `/guests/${key}`);
    const bad = await call("@kot-dev repo:nope посмотри");
    await runs.take(bad);
    await until(() => status(bad.id) === "failed");
    expect(room.invocation(bad.id)!.error).toContain("repo:velo-ui");
    expect(sources).toHaveLength(0);
    await runs.take(await call("@kot-dev repo:velo-ui посмотри"));
    expect(sources).toEqual(["/projects/proj_2"]);
  });
});

describe("files of the thread", () => {
  test("a call gets the files of the whole thread, a follow-up only the new ones", async () => {
    const runs = makeRuns();
    const file = async (name: string) => (await vasyaClient.upload(new TextEncoder().encode(name), name, "text/plain")).file.id;
    const root = (await vasyaClient.post({ channel: "general", text: "вот", file_ids: [await file("a.log")] })).message;
    await vasyaClient.post({ channel: "general", text: "и ещё", root_id: root.id, file_ids: [await file("b@x.log")] });
    await runs.take(await call("@kot-dev разбери", root.id));
    const t = [...bbFake.threads.values()][0]!;
    const input = (n: number) => t.events.filter((e) => e.type === "client/turn/requested")[n]!.data.input as { type: string; name?: string }[];
    expect(input(0).slice(1).map((f) => f.type)).toEqual([]); // a guest reads them from its copy
    expect(JSON.stringify(input(0)[0])).toContain("a.log");
    expect(JSON.stringify(input(0)[0])).toContain(".team-attachments/");
    await answer(runs, t.id, "ок");
    await vasyaClient.post({ channel: "general", text: "новое", root_id: root.id, file_ids: [await file("c.log")] });
    await runs.take(await call("@kot-dev ещё", root.id));
    expect(JSON.stringify(input(1)[0])).toContain("-c.log");
    expect(JSON.stringify(input(1)[0])).not.toContain("-a.log");
  });

  test("«give the thread to my agent» attaches the files of the whole thread; an ordinary call of the owner does not", async () => {
    const runs = makeRuns();
    const f = (await vasyaClient.upload(new TextEncoder().encode("x"), "note.txt", "text/plain")).file.id;
    const root = (await vasyaClient.post({ channel: "general", text: "файл", file_ids: [f] })).message;
    const inputs = () => [...bbFake.threads.values()].flatMap((t) => t.events.filter((e) => e.type === "client/turn/requested").map((e) => (e.data.input as { name?: string }[]).slice(1).map((x) => x.name)));
    await runs.take((await kotClient.post({ channel: "general", text: "@kot-dev прочитай", root_id: root.id })).invocations[0]!);
    expect(inputs()).toEqual([[]]);
    await answer(runs, [...bbFake.threads.values()][0]!.id, "ок");
    const assigned = room.assignAgent(kot.member, root.id, "kot-dev").invocations[0]!;
    expect(assigned.assigned).toBe(1);
    await runs.take(assigned);
    expect(inputs()).toHaveLength(2);
  });
});
