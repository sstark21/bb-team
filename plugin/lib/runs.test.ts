// The @agent call lifecycle against a real room server and a fake bb:
// duplicate threads, stuck calls, double answers, endless retries, lost calls,
// crashes mid-spawn and mid-send.
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startServer, type RoomServer } from "../../server/src/http";
import { Room } from "../../server/src/room";
import type { LocalAgentConfig } from "./agent";
import { RoomClient, type Invocation, type Member, type RoomPort } from "./client";
import { Runs, type Db, type ThreadsPort } from "./runs";

type FakeThread = { id: string; project: string; status: "active" | "idle" | "error"; inputs: unknown[][]; meta: Record<string, unknown>; output: string | null };

class FakeBb implements ThreadsPort {
  threads = new Map<string, FakeThread>();
  spawns = 0;
  sends = 0;
  /** Simulates a crash: the call starts but never returns. `after` decides whether the thread already exists. */
  hangSpawn: null | "before" | "after" = null;
  hangSend: null | "before" | "after" = null;
  spawnDelay = 0;
  private n = 0;
  async spawn({ projectId, input, metadata }: Parameters<ThreadsPort["spawn"]>[0]) {
    if (this.hangSpawn === "before") return new Promise<string>(() => {});
    await Bun.sleep(this.spawnDelay);
    const id = `thr_${++this.n}`;
    this.threads.set(id, { id, project: projectId, status: "active", inputs: [input], meta: metadata, output: null });
    this.spawns++;
    if (this.hangSpawn === "after") return new Promise<string>(() => {});
    return id;
  }
  async send(threadId: string, input: unknown[]) {
    if (this.hangSend === "before") return new Promise<void>(() => {});
    const t = this.threads.get(threadId)!;
    t.inputs.push(input);
    t.status = "active";
    this.sends++;
    if (this.hangSend === "after") return new Promise<void>(() => {});
  }
  async alive(id: string) {
    return this.threads.has(id);
  }
  async status(id: string) {
    return this.threads.get(id)?.status ?? null;
  }
  async output(id: string) {
    return this.threads.get(id)?.output ?? null;
  }
  async findSpawned(projectId: string, invocationId: string) {
    for (const t of this.threads.values()) if (t.project === projectId && (t.meta.team as { invocation?: string }).invocation === invocationId) return t.id;
    return null;
  }
  async received(threadId: string, invocationId: string) {
    return JSON.stringify(this.threads.get(threadId)?.inputs ?? []).includes(invocationId);
  }
  async upload(_p: string, _b: Uint8Array, name: string, mime: string) {
    return { type: "localFile", name, path: `attachments/${name}`, mimeType: mime };
  }
  async projectHost() {
    return { exists: true, hostId: "host_1" };
  }
  /** The thread finished its turn with this answer. */
  finish(id: string, text: string) {
    const t = this.threads.get(id)!;
    t.status = "idle";
    t.output = text;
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

function makeRuns(opts: { roomPort?: RoomPort; now?: () => number } = {}) {
  return new Runs({
    db: db as unknown as Db,
    room: () => opts.roomPort ?? kotClient,
    threads: bbFake,
    me: () => kot.member,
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
const answer = async (runs: Runs, threadId: string, text: string) => {
  bbFake.finish(threadId, text);
  await runs.finished(threadId, text, null);
};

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
    // the second call goes into the same thread
    expect(bbFake.spawns).toBe(1);
    expect(bbFake.sends).toBe(1);
    expect(runs.run(b.id)!.status).toBe("running");
    expect(runs.run(b.id)!.thread_id).toBe(thread!);
    await answer(runs, thread!, "ответ два");
    expect(finals(a.root_id).map((m) => m.text)).toEqual(["ответ раз", "ответ два"]);
    expect([status(a.id), status(b.id)]).toEqual(["done", "done"]);
  });

  test("an idle event for a thread with no running call changes nothing", async () => {
    const runs = makeRuns();
    await runs.finished("thr_unknown", "x", null);
    expect(runs.recent()).toHaveLength(0);
  });
});

describe("crashes and restarts", () => {
  test("crash after the thread was spawned: recovery finds it instead of spawning a second one", async () => {
    bbFake.hangSpawn = "after";
    const first = makeRuns();
    const inv = await call("@kot-dev глянь");
    void first.take(inv);
    await until(() => bbFake.spawns === 1);
    expect(first.run(inv.id)!.status).toBe("starting");
    // restart
    bbFake.hangSpawn = null;
    const runs = makeRuns();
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

  test("a call the room shows as taken but this bb lost is closed with a note", async () => {
    const inv = await call("@kot-dev глянь");
    await kotClient.claim(inv.id); // claimed by a seat that then lost its data
    const runs = makeRuns({ now: () => Date.now() + 10 * 60_000 });
    await runs.recover();
    expect(status(inv.id)).toBe("failed");
    expect(finals(inv.root_id)[0]!.text).toContain("прервался");
  });

  test("a running call whose idle event was missed is settled by the sweep", async () => {
    let shift = 0;
    const runs = makeRuns({ now: () => Date.now() + shift });
    const inv = await call("@kot-dev глянь");
    await runs.take(inv);
    bbFake.finish(runs.run(inv.id)!.thread_id!, "ответ без события");
    shift = 2 * 60_000;
    await runs.sweep();
    expect(finals(inv.root_id).map((m) => m.text)).toEqual(["ответ без события"]);
  });
});

describe("delivery", () => {
  test("a lost response to the final post does not double the answer", async () => {
    let lose = 1;
    const port: RoomPort = {
      claim: (id) => kotClient.claim(id),
      setStatus: (id, s, e) => kotClient.setStatus(id, s, e),
      thread: (r) => kotClient.thread(r),
      download: (f) => kotClient.download(f),
      invocations: () => kotClient.invocations(),
      post: async (input) => {
        const r = await kotClient.post(input);
        if (input.final && lose-- > 0) throw new TypeError("fetch failed (response lost)");
        return r;
      },
    };
    const runs = makeRuns({ roomPort: port });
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
    let down = true;
    const port: RoomPort = {
      claim: (id) => kotClient.claim(id),
      setStatus: (id, s, e) => (down ? Promise.reject(new TypeError("fetch failed")) : kotClient.setStatus(id, s, e)),
      thread: (r) => kotClient.thread(r),
      download: (f) => kotClient.download(f),
      invocations: () => kotClient.invocations(),
      post: (input) => (down ? Promise.reject(new TypeError("fetch failed")) : kotClient.post(input)),
    };
    down = false;
    const runs = makeRuns({ roomPort: port });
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
});

describe("intake", () => {
  test("a network error while claiming leaves the call queued; it runs on the next try", async () => {
    let fail = 1;
    const port: RoomPort = {
      claim: (id) => (fail-- > 0 ? Promise.reject(new TypeError("fetch failed")) : kotClient.claim(id)),
      setStatus: (id, s, e) => kotClient.setStatus(id, s, e),
      thread: (r) => kotClient.thread(r),
      download: (f) => kotClient.download(f),
      invocations: () => kotClient.invocations(),
      post: (i) => kotClient.post(i),
    };
    const runs = makeRuns({ roomPort: port });
    const inv = await call("@kot-dev глянь");
    await runs.take(inv);
    expect(runs.run(inv.id)).toBeNull();
    expect(status(inv.id)).toBe("queued");
    expect(room.thread(inv.root_id)).toHaveLength(1); // nothing was posted
    const [again] = (await kotClient.pending()).invocations as Invocation[];
    await runs.take(again!);
    expect(runs.run(inv.id)!.status).toBe("running");
  });

  test("guest calls get a worktree and accept-edits; the owner's own call does not share their thread", async () => {
    const runs = makeRuns();
    const guest = await call("@kot-dev глянь");
    await runs.take(guest);
    const own = (await kotClient.post({ channel: "general", text: "@kot-dev и я", root_id: guest.root_id })).invocations[0]!;
    await runs.take(own);
    expect(bbFake.spawns).toBe(2);
    expect(runs.run(guest.id)!.thread_id).not.toBe(runs.run(own.id)!.thread_id);
  });
});
