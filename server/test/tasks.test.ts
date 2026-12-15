// Tasks on channel threads, "give to my agent", the guest switch and the plugin archive.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { servedPluginVersion, startServer, type RoomServer } from "../src/http";
import { Room } from "../src/room";

const dir = mkdtempSync(join(tmpdir(), "team-tasks-"));
const room = new Room(join(dir, "team.sqlite"));
let srv: RoomServer;
const kot = room.addMember("kot");
const vasya = room.addMember("vasya");

beforeAll(() => {
  srv = startServer(room, { port: 0, hostname: "127.0.0.1", dataDir: dir, log: () => {} });
  room.addAgent(kot.member, "kot-dev");
  room.setChannelAgent(kot.member, "general", "kot-dev", true);
});
afterAll(() => {
  srv.stop();
  room.close();
  rmSync(dir, { recursive: true, force: true });
});

const post = (who: typeof kot, text: string, root_id?: number) => room.postMessage(who.member, { channel: "general", text, root_id });
const call = (who: typeof kot, method: string, path: string, body?: unknown) =>
  fetch(`${srv.url}${path}`, { method, headers: { authorization: `Bearer ${who.token}`, "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });

describe("tasks", () => {
  test("a person takes, starts, finishes and drops a thread; a reply id points at its root", () => {
    const root = post(vasya, "надо починить вход").message;
    const reply = post(kot, "посмотрю", root.id).message;
    const taken = room.setTask(kot.member, reply.id, "take")!;
    expect(taken).toMatchObject({ root_id: root.id, status: "taken", assignee_id: kot.member.id, agent_id: null });
    expect(room.setTask(kot.member, root.id, "start")!.status).toBe("in_progress");
    expect(room.setTask(vasya.member, root.id, "done")).toMatchObject({ status: "done", assignee_id: kot.member.id, updated_by: vasya.member.id });
    expect(room.setTask(vasya.member, root.id, "drop")).toBeNull();
    expect(room.tasks().some((t) => t.root_id === root.id)).toBe(false);
    expect(room.eventsSince(0, 5000).events.filter((e) => e.type === "task.updated").at(-1)!.payload).toEqual({ root_id: root.id, task: null });
    expect(() => room.setTask(kot.member, 99999, "take")).toThrow("no message");
    expect(() => room.setTask(kot.member, root.id, "bogus" as never)).toThrow("task action");
  });

  test("a running call of the assignee's agent moves a taken task to in_progress, and never to done", () => {
    const root = post(vasya, "отчёт").message;
    room.setTask(kot.member, root.id, "take");
    const [inv] = post(kot, "@kot-dev сделай", root.id).invocations;
    room.claimInvocation(kot.member, inv!.id, "seat-kot-1");
    room.setInvocationStatus(kot.member, inv!.id, "running");
    expect(room.task(root.id)).toMatchObject({ status: "in_progress", agent_id: inv!.agent_id });
    room.setInvocationStatus(kot.member, inv!.id, "done");
    expect(room.task(root.id)!.status).toBe("in_progress");
  });

  test("give to my agent: a visible message, a call by the owner, a taken task", async () => {
    const root = post(vasya, "вот лог ошибки").message;
    expect((await call(vasya, "POST", `/api/threads/${root.id}/assign`, { agent: "kot-dev" })).status).toBe(403);
    const res = await call(kot, "POST", `/api/threads/${root.id}/assign`, { agent: "kot-dev" });
    expect(res.status).toBe(201);
    const out = (await res.json()) as { message: { root_id: number; text: string }; invocations: { requested_by_id: string; owner_id: string; root_id: number }[]; task: { status: string; agent_id: string } };
    expect(out.message.root_id).toBe(root.id);
    expect(out.invocations).toHaveLength(1);
    expect(out.invocations[0]!.requested_by_id).toBe(out.invocations[0]!.owner_id);
    expect(out.task.status).toBe("taken");
    const thread = (await (await call(vasya, "GET", `/api/threads/${root.id}`)).json()) as { task: { status: string } };
    expect(thread.task.status).toBe("taken");
    const state = (await (await call(vasya, "GET", "/api/state")).json()) as { tasks: { root_id: number }[] };
    expect(state.tasks.some((t) => t.root_id === root.id)).toBe(true);
  });

  test("give to an agent that is not in the channel: refused, nothing posted, no task", async () => {
    room.addAgent(kot.member, "kot-side");
    const root = post(vasya, "ещё одно").message;
    const before = room.thread(root.id).length;
    const res = await call(kot, "POST", `/api/threads/${root.id}/assign`, { agent: "kot-side" });
    expect(res.status).toBe(409);
    expect(room.thread(root.id)).toHaveLength(before);
    expect(room.task(root.id)).toBeNull();
  });
});

describe("guest switch", () => {
  test("off: nobody but the owner calls an agent, neither people nor agents; on: an open agent answers", () => {
    room.updateAgent(kot.member, "kot-dev", { policy: "all" });
    room.guestCalls = false;
    const refused = post(vasya, "@kot-dev привет");
    expect(refused.invocations).toHaveLength(0);
    expect(refused.skipped[0]!.reason).toContain("выключены администратором");
    room.addAgent(vasya.member, "vasya-dev");
    room.setChannelAgent(vasya.member, "general", "vasya-dev", true);
    const byAgent = room.postMessage(vasya.member, { channel: "general", text: "@kot-dev от агента", as_agent: "vasya-dev" });
    expect(byAgent.invocations).toHaveLength(0);
    expect(post(kot, "@kot-dev свой").invocations).toHaveLength(1);
    room.guestCalls = true;
    expect(post(vasya, "@kot-dev привет").invocations).toHaveLength(1);
  });
});

describe("plugin archive", () => {
  test("a member downloads the plugin's sources; without a token nothing", async () => {
    expect((await fetch(`${srv.url}/api/plugin.tar.gz`)).status).toBe(401);
    const res = await call(vasya, "GET", "/api/plugin.tar.gz");
    expect(res.status).toBe(200);
    const file = join(dir, "got.tar.gz");
    writeFileSync(file, new Uint8Array(await res.arrayBuffer()));
    const list = execFileSync("tar", ["-tzf", file]).toString().split("\n");
    expect(list).toContain("plugin/server.ts");
    expect(list).toContain("plugin/guard/guard.cjs");
    // production dependencies ship in the archive (bb does not install them for a path install); dev ones and secrets do not
    expect(list).toContain("plugin/node_modules/zod/package.json");
    expect(list.some((f) => f.includes("node_modules/typescript") || f.includes("node_modules/@get-bb") || f.endsWith(".env"))).toBe(false);
  });

  test("the server names the version of the plugin it serves: the one members update to", async () => {
    const served = (JSON.parse(readFileSync(join(import.meta.dir, "..", "..", "plugin", "package.json"), "utf8")) as { version: string }).version;
    const me = (await (await call(vasya, "GET", "/api/me")).json()) as { server: { pluginVersion: string | null } };
    expect(me.server.pluginVersion).toBe(served);
    const st = (await (await call(vasya, "GET", "/api/state")).json()) as { server: { pluginVersion: string | null } };
    expect(st.server.pluginVersion).toBe(served);
    // the archive inside the image carries the same package.json
    const file = join(dir, "v.tar.gz");
    writeFileSync(file, new Uint8Array(await (await call(vasya, "GET", "/api/plugin.tar.gz")).arrayBuffer()));
    expect(JSON.parse(execFileSync("tar", ["-xzOf", file, "plugin/package.json"]).toString()).version).toBe(served);
  });

  test("no archive to serve, or a package.json without a release version: no recommendation", () => {
    const root = join(dir, "fake");
    mkdirSync(join(root, "plugin"), { recursive: true });
    writeFileSync(join(root, "plugin", "package.json"), JSON.stringify({ version: "9.9.9" }));
    expect(servedPluginVersion(root)).toBeNull(); // neither team-plugin.tar.gz nor plugin/server.ts
    writeFileSync(join(root, "team-plugin.tar.gz"), "");
    expect(servedPluginVersion(root)).toBe("9.9.9");
    writeFileSync(join(root, "plugin", "package.json"), JSON.stringify({ version: "main" }));
    expect(servedPluginVersion(root)).toBeNull();
  });
});

describe("claiming a call not from the owner", () => {
  const guestCall = () => {
    room.updateAgent(kot.member, "kot-dev", { policy: "all" });
    room.guestCalls = true;
    return post(vasya, "@kot-dev посмотри").invocations[0]!;
  };

  test("a plugin without the guard, or without a version, never gets it", () => {
    for (const version of [null, "0.5.0", "0.6.1"]) {
      const inv = guestCall();
      const res = room.claimInvocation(kot.member, inv.id, "seat-old-1", version);
      expect(res.claimed).toBe(false);
      expect(room.invocation(inv.id)).toMatchObject({ status: "failed" });
      expect(room.invocation(inv.id)!.error).toContain("старый плагин");
    }
    expect(room.claimInvocation(kot.member, guestCall().id, "seat-new-1", "0.7.0").claimed).toBe(true);
    // the owner's own call still goes to an old plugin
    expect(room.claimInvocation(kot.member, post(kot, "@kot-dev свой").invocations[0]!.id).claimed).toBe(true);
  });

  test("queued before the switch was turned off, it is closed instead of handed out; version travels over HTTP", async () => {
    const inv = guestCall();
    room.guestCalls = false;
    const res = await call(kot, "POST", `/api/invocations/${inv.id}/claim`, { seat: "seat-new-1", version: "0.7.0" });
    expect(await res.json()).toMatchObject({ claimed: false, invocation: { status: "failed", error: "вызовы чужих агентов выключены администратором" } });
    const on = guestCall();
    const ok = await call(kot, "POST", `/api/invocations/${on.id}/claim`, { seat: "seat-new-1", version: "0.7.0" });
    expect(await ok.json()).toMatchObject({ claimed: true });
  });

  test("an unknown thread is 404", async () => {
    expect((await call(kot, "GET", "/api/threads/999999")).status).toBe(404);
  });
});
