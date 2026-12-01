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
import { RoomClient, type Invocation, type Member, type RoomPort } from "./client";
import { Runs, type Db, type ThreadsPort, type TurnState } from "./runs";

type Turn = { seq: number; inv: string | null; state: "queued" | "running" | "done" | "failed"; text: string | null };
type FakeThread = { id: string; project: string; status: "active" | "idle" | "error"; turns: Turn[]; seq: number; meta: Record<string, unknown>; pending: number };
const invOf = (input: unknown) => JSON.stringify(input).match(/inv_[0-9a-f]+/)?.[0] ?? null;

/** A bb whose threads run turns one at a time, like the real one with queue-if-active. */
class FakeBb implements ThreadsPort {
  threads = new Map<string, FakeThread>();
  spawns = 0;
  sends = 0;
  /** Simulates a crash: the call starts but never returns. `after`: the request already reached bb. */
  hangSpawn: null | "before" | "after" = null;
  hangSend: null | "before" | "after" = null;
  spawnDelay = 0;
  sendDelay = 0;
  private n = 0;
  private addTurn(t: FakeThread, inv: string | null) {
    const running = t.turns.some((x) => x.state === "running");
    t.turns.push({ seq: ++t.seq, inv, state: running ? "queued" : "running", text: null });
    t.status = "active";
  }
  async spawn({ projectId, input, metadata }: Parameters<ThreadsPort["spawn"]>[0]) {
    if (this.hangSpawn === "before") return new Promise<string>(() => {});
    await Bun.sleep(this.spawnDelay);
    const id = `thr_${++this.n}`;
    const t: FakeThread = { id, project: projectId, status: "active", turns: [], seq: 0, meta: metadata, pending: 0 };
    this.threads.set(id, t);
    this.addTurn(t, invOf(input));
    this.spawns++;
    if (this.hangSpawn === "after") return new Promise<string>(() => {});
    return id;
  }
  async send(threadId: string, input: unknown[]) {
    if (this.hangSend === "before") return new Promise<void>(() => {});
    await Bun.sleep(this.sendDelay);
    this.addTurn(this.threads.get(threadId)!, invOf(input));
    this.sends++;
    if (this.hangSend === "after") return new Promise<void>(() => {});
  }
  /** The owner types into the agent's thread. */
  ownerTurn(threadId: string) {
    this.addTurn(this.threads.get(threadId)!, null);
  }
  /** The running turn ends with this text; the next queued turn starts. */
  finish(threadId: string, text: string, state: "done" | "failed" = "done") {
    const t = this.threads.get(threadId)!;
    const cur = t.turns.find((x) => x.state === "running")!;
    Object.assign(cur, { state, text });
    const next = t.turns.find((x) => x.state === "queued");
    if (next) next.state = "running";
    t.status = next ? "active" : "idle";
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
    const t = this.threads.get(id)?.turns.find((x) => x.inv === inv && x.seq > afterSeq);
    if (!t) return { state: "absent" };
    if (t.state === "queued") return { state: "requested" };
    if (t.state === "running") return { state: "running" };
    return t.state === "done" ? { state: "done", text: t.text } : { state: "failed", error: "ход упал" };
  }
  async pendingInteractions(id: string) {
    return this.threads.get(id)?.pending ?? 0;
  }
  async findSpawned(projectId: string, invocationId: string) {
    for (const t of this.threads.values()) if (t.project === projectId && (t.meta.team as { invocation?: string }).invocation === invocationId) return t.id;
    return null;
  }
  async upload(_p: string, _b: Uint8Array, name: string, mime: string) {
    return { type: "localFile", name, path: `attachments/${name}`, mimeType: mime };
  }
  async projectHost() {
    return { exists: true, hostId: "host_1" };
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
  dir = mkdtempSync(join(tmpdir(), "team-runs-"));
  room = new Room(join(dir, "t.sqlite"));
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

function makeRuns(opts: { roomPort?: RoomPort; now?: () => number; seat?: string } = {}) {
  return new Runs({
    db: db as unknown as Db,
    room: () => opts.roomPort ?? kotClient,
    threads: bbFake,
    me: () => kot.member,
    seat: opts.seat ?? "seat_mac_1",
    directory: () => ({ members: room.members().map((m) => ({ id: m.id, name: m.name, revoked: !!m.revoked_at, online: true })), agents: room.agents() }),
    channelName: () => "general",
    agent: (id) => room.agent(id),
    localAgent: (h) => (h === "kot-dev" ? cfg : null),
    preset: async () => null,
    log: (k, t) => logs.push(`${k}: ${t}`),
    now: opts.now,
  });
}
const call = async (text: string, root?: number) => (await vasyaClient.post({ channel: "general", text, root_id: root ?? null })).invocations[0]!;
const finals = (root: number) => room.thread(root).filter((m) => m.author_kind === "agent" && m.final === 1);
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
  post: (i) => kotClient.post(i),
  ...over,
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
    expect(bbFake.threads.get(t)!.turns.filter((x) => x.inv === b.id)).toHaveLength(1);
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

describe("intake", () => {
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
});
