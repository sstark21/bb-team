import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { backupDue, runBackup } from "../src/backup";
import { DEFAULT_AGENT_POLICY } from "../../plugin/lib/protocol";
import { GUEST_CALLS_PER_HOUR, MAX_CHAIN_DEPTH, OWNER_CALLS_PER_HOUR, parseMentions, Room, RoomError } from "../src/room";

let dir: string;
let room: Room;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "team-room-"));
  room = new Room(join(dir, "t.sqlite"));
  room.guestCalls = true;
});
afterEach(() => {
  room.close();
  rmSync(dir, { recursive: true, force: true });
});

const setup = () => {
  const kot = room.addMember("kot");
  const vasya = room.addMember("vasya");
  room.addAgent(kot.member, "kot-dev", "Kot's dev agent");
  const agent = room.updateAgent(kot.member, "kot-dev", { policy: "all" }); // opened to the team on purpose
  room.setChannelAgent(kot.member, "general", "kot-dev", true);
  return { kot, vasya, agent };
};

describe("mentions", () => {
  test("parse handles, skip emails and trailing dots", () => {
    expect(parseMentions("@Kot-Dev посмотри, и @vasya. mail me a@b.com @kot-dev")).toEqual(["kot-dev", "vasya"]);
    expect(parseMentions("(@kot.dev) end")).toEqual(["kot.dev"]);
  });
});

describe("members", () => {
  test("token is shown once, stored hashed, revoke works at once", () => {
    const { member, token } = room.addMember("kot");
    expect(room.authenticate(token)?.id).toBe(member.id);
    const row = room.db.query(`SELECT token_sha256 FROM members WHERE id = ?`).get(member.id) as { token_sha256: string };
    expect(row.token_sha256).not.toContain(token.slice(3));
    room.revokeMember("kot");
    expect(room.authenticate(token)).toBeNull();
  });
  test("rotate invalidates the old token", () => {
    const { token } = room.addMember("kot");
    const fresh = room.rotateToken("kot");
    expect(room.authenticate(token)).toBeNull();
    expect(room.authenticate(fresh)?.name).toBe("kot");
  });
  test("names and agent handles share one namespace", () => {
    const { member } = room.addMember("kot");
    expect(() => room.addAgent(member, "kot")).toThrow(RoomError);
    room.addAgent(member, "helper");
    expect(() => room.addMember("helper")).toThrow(RoomError);
  });
});

describe("agents in channels (safe mode)", () => {
  test("only the owner adds an agent to a channel", () => {
    const { vasya } = setup();
    expect(() => room.setChannelAgent(vasya.member, "general", "kot-dev", true)).toThrow("only the owner");
  });
  test("an agent outside the channel is not invoked", () => {
    const kot = room.addMember("kot");
    room.addAgent(kot.member, "kot-dev");
    const r = room.postMessage(kot.member, { channel: "general", text: "@kot-dev hi" });
    expect(r.invocations).toHaveLength(0);
    expect(r.skipped[0]!.reason).toContain("только хозяин");
  });
});

describe("invocations", () => {
  test("@agent queues an invocation for the owner with the thread root", () => {
    const { kot, vasya, agent } = setup();
    const r = room.postMessage(vasya.member, { channel: "general", text: "@kot-dev посмотри макет" });
    expect(r.invocations).toHaveLength(1);
    const inv = r.invocations[0]!;
    expect(inv).toMatchObject({ agent_id: agent.id, owner_id: kot.member.id, root_id: r.message.id, status: "queued", depth: 1 });
    expect(room.pendingFor(kot.member).map((i) => i.id)).toEqual([inv.id]);
    expect(room.pendingFor(vasya.member)).toHaveLength(0);
  });

  test("a reply in a thread keeps the root; the agent's answer lands in the same thread", () => {
    const { kot, vasya } = setup();
    const first = room.postMessage(vasya.member, { channel: "general", text: "@kot-dev раз" });
    const reply = room.postMessage(vasya.member, { channel: "general", text: "@kot-dev два", root_id: first.message.id });
    expect(reply.invocations[0]!.root_id).toBe(first.message.id);
    const ans = room.postMessage(kot.member, { channel: "general", text: "ответ", as_agent: "kot-dev", invocation_id: reply.invocations[0]!.id });
    expect(ans.message.root_id).toBe(first.message.id);
    expect(ans.message.author_kind).toBe("agent");
    expect(room.thread(first.message.id).map((m) => m.text)).toEqual(["@kot-dev раз", "@kot-dev два", "ответ"]);
  });

  test("only the owner posts as the agent and claims its invocations", () => {
    const { vasya } = setup();
    const r = room.postMessage(vasya.member, { channel: "general", text: "@kot-dev hi" });
    expect(() => room.postMessage(vasya.member, { channel: "general", text: "fake", as_agent: "kot-dev" })).toThrow("only the owner");
    expect(() => room.claimInvocation(vasya.member, r.invocations[0]!.id)).toThrow("not your agent");
  });

  test("claim is single-winner and idempotent", () => {
    const { kot, vasya } = setup();
    const inv = room.postMessage(vasya.member, { channel: "general", text: "@kot-dev hi" }).invocations[0]!;
    expect(room.claimInvocation(kot.member, inv.id, null, "0.7.0").claimed).toBe(true);
    expect(room.claimInvocation(kot.member, inv.id, null, "0.7.0").claimed).toBe(false);
    expect(room.pendingFor(kot.member)).toHaveLength(0);
  });

  test("policy owner: colleagues cannot call the agent", () => {
    const { kot, vasya } = setup();
    room.updateAgent(kot.member, "kot-dev", { policy: "owner" });
    expect(room.postMessage(vasya.member, { channel: "general", text: "@kot-dev hi" }).invocations).toHaveLength(0);
    expect(room.postMessage(kot.member, { channel: "general", text: "@kot-dev hi" }).invocations).toHaveLength(1);
  });

  test("agent → agent chains stop at the depth limit; an agent never calls itself", () => {
    const { kot, vasya } = setup();
    const petya = room.addMember("petya");
    room.addAgent(petya.member, "petya-bot");
    room.updateAgent(petya.member, "petya-bot", { policy: "all" });
    room.setChannelAgent(petya.member, "general", "petya-bot", true);
    let inv = room.postMessage(vasya.member, { channel: "general", text: "@kot-dev go" }).invocations[0]!;
    const turns: [typeof kot, string, string][] = [
      [kot, "kot-dev", "@petya-bot @kot-dev"],
      [petya, "petya-bot", "@kot-dev"],
      [kot, "kot-dev", "@petya-bot"],
    ];
    const depths: number[] = [inv.depth];
    for (const [who, as, text] of turns) {
      const r = room.postMessage(who.member, { channel: "general", text, as_agent: as, invocation_id: inv.id });
      if (!r.invocations.length) {
        expect(r.skipped.some((s) => s.reason.includes("цепочка"))).toBe(true);
        break;
      }
      if (as === "kot-dev") expect(r.skipped.some((s) => s.reason.includes("сам себя"))).toBe(true);
      inv = r.invocations[0]!;
      depths.push(inv.depth);
    }
    expect(Math.max(...depths)).toBe(MAX_CHAIN_DEPTH);
  });

  test("guest calls are rate-limited per agent per hour; owner calls have their own, higher limit", () => {
    const { kot, vasya } = setup();
    for (let i = 0; i < GUEST_CALLS_PER_HOUR; i++) expect(room.postMessage(vasya.member, { channel: "general", text: `@kot-dev ${i}` }).invocations).toHaveLength(1);
    expect(room.postMessage(vasya.member, { channel: "general", text: "@kot-dev more" }).skipped[0]!.reason).toContain("лимит");
    for (let i = 0; i < OWNER_CALLS_PER_HOUR; i++) expect(room.postMessage(kot.member, { channel: "general", text: `@kot-dev mine ${i}` }).invocations).toHaveLength(1);
    expect(room.postMessage(kot.member, { channel: "general", text: "@kot-dev loop" }).skipped[0]!.reason).toContain("лимит 60");
  });

  test("an agent the owner closed answers only the owner until they open it", () => {
    const kot = room.addMember("kot");
    const vasya = room.addMember("vasya");
    room.addAgent(kot.member, "kot-dev");
    expect(room.updateAgent(kot.member, "kot-dev", { policy: "owner" }).policy).toBe("owner"); // the owner closes it
    room.setChannelAgent(kot.member, "general", "kot-dev", true);
    expect(room.postMessage(vasya.member, { channel: "general", text: "@kot-dev hi" }).skipped[0]!.reason).toContain("закрыт хозяином");
    expect(room.postMessage(kot.member, { channel: "general", text: "@kot-dev hi" }).invocations).toHaveLength(1);
  });

  test("a closed agent: the colleague gets a notice where they wrote, once, and a way to ask", () => {
    const kot = room.addMember("kot");
    const vasya = room.addMember("vasya");
    room.addAgent(kot.member, "kot-dev");
    room.updateAgent(kot.member, "kot-dev", { policy: "owner" });
    room.setChannelAgent(kot.member, "general", "kot-dev", true);
    const first = room.postMessage(vasya.member, { channel: "general", text: "@kot-dev hi" });
    expect(first.skipped[0]).toMatchObject({ handle: "kot-dev", code: "closed" });
    const notices = () => room.messages("general", { withReplies: true }).filter((m) => m.author_kind === "app" && m.author_id === "team");
    expect(notices()).toHaveLength(1);
    expect(notices()[0]!.meta?.access).toEqual({ agent: "kot-dev", state: "closed", requester_id: vasya.member.id });
    expect(notices()[0]!.mentions).toEqual([]);
    room.postMessage(vasya.member, { channel: "general", text: "@kot-dev again" });
    expect(notices()).toHaveLength(1); // not a notice per attempt
    // one notice per person and agent per hour, in a thread too; after an hour a new one
    room.postMessage(vasya.member, { channel: "general", text: "@kot-dev in thread", root_id: first.message.id });
    expect(notices()).toHaveLength(1);
    const now = Date.now();
    room.now = () => now + 2 * 3600_000;
    room.postMessage(vasya.member, { channel: "general", text: "@kot-dev later", root_id: first.message.id });
    expect(notices().map((m) => m.root_id)).toEqual([null, first.message.id]);
    // the owner's own call leaves no notice
    room.postMessage(kot.member, { channel: "general", text: "@kot-dev mine" });
    expect(notices()).toHaveLength(2);
  });

  test("asking for access: a channel message that names the owner, once per hour; no invocation is created", () => {
    const kot = room.addMember("kot");
    const vasya = room.addMember("vasya");
    room.addAgent(kot.member, "kot-dev");
    room.updateAgent(kot.member, "kot-dev", { policy: "owner" });
    room.setChannelAgent(kot.member, "general", "kot-dev", true);
    const r = room.requestAgentAccess(vasya.member, "kot-dev", "general");
    expect(r.message).toMatchObject({ author_kind: "app", author_id: "team", root_id: null, mentions: ["kot"] });
    expect(r.message!.text).toContain("@kot");
    expect(r.message!.meta?.access).toEqual({ agent: "kot-dev", state: "request", requester_id: vasya.member.id });
    expect(room.pendingFor(kot.member)).toHaveLength(0);
    expect(room.requestAgentAccess(vasya.member, "kot-dev", "general")).toMatchObject({ message: null, duplicate: true });
    room.now = () => Date.now() + 2 * 3600_000;
    expect(room.requestAgentAccess(vasya.member, "kot-dev", "general").message).not.toBeNull();
    expect(() => room.requestAgentAccess(kot.member, "kot-dev", "general")).toThrow("ваш агент");
    expect(() => room.requestAgentAccess(vasya.member, "nobody", "general")).toThrow(RoomError);
    // the owner opens it: the colleague's call now goes through, an ask for an open agent is a no-op
    room.updateAgent(kot.member, "kot-dev", { policy: "all" });
    expect(room.requestAgentAccess(vasya.member, "kot-dev", "general")).toMatchObject({ message: null, already_open: true });
    expect(room.postMessage(vasya.member, { channel: "general", text: "@kot-dev hi" }).invocations).toHaveLength(1);
  });

  test("asking for access: only for an agent that is in that channel; the ask lands in the given thread", () => {
    const kot = room.addMember("kot");
    const vasya = room.addMember("vasya");
    room.addAgent(kot.member, "kot-dev");
    room.updateAgent(kot.member, "kot-dev", { policy: "owner" });
    const design = room.addChannel("design");
    expect(() => room.requestAgentAccess(vasya.member, "kot-dev", "design")).toThrow("нет в #design");
    room.setChannelAgent(kot.member, "design", "kot-dev", true);
    const root = room.postMessage(vasya.member, { channel: "design", text: "макет" }).message;
    const r = room.requestAgentAccess(vasya.member, "kot-dev", "design", root.id);
    expect(r.message).toMatchObject({ channel_id: design.id, root_id: root.id });
    expect(() => room.requestAgentAccess(vasya.member, "kot-dev", "general")).toThrow(); // not in #general (and one ask per hour)
  });

  test("a closed notice comes once per person and agent, not per thread; removing an agent closes its waiting calls", () => {
    const { kot, vasya } = setup();
    room.updateAgent(kot.member, "kot-dev", { policy: "owner" });
    const a = room.postMessage(vasya.member, { channel: "general", text: "@kot-dev раз" });
    room.postMessage(vasya.member, { channel: "general", text: "@kot-dev два", root_id: a.message.id });
    room.postMessage(vasya.member, { channel: "general", text: "@kot-dev три" });
    expect(room.messages("general", { withReplies: true }).filter((m) => m.author_id === "team")).toHaveLength(1);
    const mine = room.postMessage(kot.member, { channel: "general", text: "@kot-dev свой" }).invocations[0]!;
    room.removeAgent(kot.member, "kot-dev");
    expect(room.invocation(mine.id)).toMatchObject({ status: "failed" });
    expect(room.pendingFor(kot.member)).toHaveLength(0);
  });

  test("the default policy of a new agent is the one constant", () => {
    const kot = room.addMember("kot");
    expect(room.addAgent(kot.member, "kot-new").policy).toBe(DEFAULT_AGENT_POLICY);
  });

  test("an open agent whose owner is offline: the call waits queued, is taken when the owner's bb comes back, then runs and answers", () => {
    const { kot, vasya } = setup();
    const inv = room.postMessage(vasya.member, { channel: "general", text: "@kot-dev сделай" }).invocations[0]!;
    // nobody claims while the owner's bb is closed: it just stays queued, even a day later
    room.now = () => Date.now() + 24 * 3600_000;
    expect(room.invocation(inv.id)!.status).toBe("queued");
    expect(room.pendingFor(kot.member).map((i) => i.id)).toEqual([inv.id]);
    // the bb comes up and takes what it missed
    expect(room.claimInvocation(kot.member, inv.id, "seat-1", "0.7.0").claimed).toBe(true);
    expect(room.invocation(inv.id)!.status).toBe("delivered");
    room.setInvocationStatus(kot.member, inv.id, "running");
    expect(room.invocation(inv.id)!.status).toBe("running");
    const ans = room.postMessage(kot.member, { channel: "general", text: "готово", as_agent: "kot-dev", invocation_id: inv.id, final: true });
    room.setInvocationStatus(kot.member, inv.id, "done");
    expect(room.invocation(inv.id)!.status).toBe("done");
    expect(ans.message.root_id).toBe(inv.root_id);
  });

  test("a revoked owner's agent is not invoked", () => {
    const { vasya } = setup();
    room.revokeMember("kot");
    expect(room.postMessage(vasya.member, { channel: "general", text: "@kot-dev hi" }).skipped[0]!.reason).toContain("отключён");
  });
});

describe("events and catch-up", () => {
  test("events after a cursor replay in order; more flag pages", () => {
    const { vasya } = setup();
    const cursor = room.lastEventId();
    for (let i = 0; i < 5; i++) room.postMessage(vasya.member, { channel: "general", text: `m${i}` });
    const { events, more } = room.eventsSince(cursor, 3);
    expect(more).toBe(true);
    expect(events.map((e) => (e.payload as { message: { text: string } }).message.text)).toEqual(["m0", "m1", "m2"]);
  });
});

describe("backup", () => {
  test("daily copy, file mirror, pruning", () => {
    const { vasya } = setup();
    room.postMessage(vasya.member, { channel: "general", text: "hello" });
    const backups = join(dir, "b");
    expect(backupDue(backups, 3, new Date("2026-12-01T04:00:00"))).toBe(true);
    for (let d = 1; d <= 16; d++) runBackup(room, join(dir, "data"), backups, new Date(`2026-11-${String(d).padStart(2, "0")}T05:00:00Z`));
    const copies = readdirSync(backups).filter((f) => f.endsWith(".sqlite"));
    expect(copies).toHaveLength(14);
    const copy = new Room(join(backups, copies.at(-1)!));
    expect(copy.messages("general").map((m) => m.text)).toContain("hello");
    copy.close();
  });
});
