// Linear webhook: signature, replay window, routing to channels, what reaches the channel.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LINEAR_HOOK_PATH, startServer, type RoomServer } from "../src/http";
import { identifierFromUrl, linearChange, linearSignatureOk } from "../src/linear";
import { Room, RoomError } from "../src/room";

const SECRET = "lin_wh_test_secret";
const NOW = 1_780_000_000_000;

const issueUpdate = (over: Record<string, unknown> = {}) => ({
  action: "update",
  type: "Issue",
  actor: { id: "u1", type: "user", name: "Вася" },
  data: {
    id: "i1",
    identifier: "FE-12",
    title: "Кнопка оплаты",
    url: "https://linear.app/kot/issue/FE-12/knopka-oplaty",
    team: { id: "t1", key: "FE", name: "Frontend" },
    state: { id: "s2", name: "In Progress", type: "started" },
    assignee: { id: "u2", name: "Петя" },
    projectId: "p1",
    project: { id: "p1", name: "Checkout" },
  },
  updatedFrom: { stateId: "s1", updatedAt: "x" },
  url: "https://linear.app/kot/issue/FE-12/knopka-oplaty",
  webhookTimestamp: NOW,
  ...over,
});
const comment = (body: string, over: Record<string, unknown> = {}) => ({
  action: "create",
  type: "Comment",
  actor: { id: "u1", type: "user", name: "Вася" },
  data: { id: "c1", body, issueId: "i1", userId: "u1" },
  url: "https://linear.app/kot/issue/FE-12/knopka-oplaty#comment-77217de3",
  webhookTimestamp: NOW,
  ...over,
});

describe("payloads", () => {
  test("signature is HMAC-SHA256 hex of the raw body", () => {
    const body = JSON.stringify({ a: 1 });
    const sig = createHmac("sha256", SECRET).update(body).digest("hex");
    expect(linearSignatureOk(body, sig, SECRET)).toBe(true);
    expect(linearSignatureOk(body + " ", sig, SECRET)).toBe(false);
    expect(linearSignatureOk(body, sig, "other")).toBe(false);
    expect(linearSignatureOk(body, null, SECRET)).toBe(false);
    expect(linearSignatureOk(body, "zz", SECRET)).toBe(false);
  });

  test("status and assignee changes; other edits are dropped", () => {
    const s = linearChange(issueUpdate())!;
    expect(s.meta).toEqual({ event: "status", identifier: "FE-12", url: "https://linear.app/kot/issue/FE-12/knopka-oplaty", title: "Кнопка оплаты", team: "FE" });
    expect(s.text).toContain("статус → **In Progress**");
    expect(s.projectId).toBe("p1");
    const a = linearChange(issueUpdate({ updatedFrom: { assigneeId: null } }))!;
    expect(a.meta.event).toBe("assignee");
    expect(a.text).toContain("назначена на **Петя**");
    const both = linearChange(issueUpdate({ updatedFrom: { assigneeId: "u3", stateId: "s1" } }))!;
    expect(both.text).toContain("статус →");
    expect(both.text).toContain("назначена");
    const un = linearChange(issueUpdate({ updatedFrom: { assigneeId: "u2" }, data: { ...issueUpdate().data, assignee: null } }))!;
    expect(un.text).toContain("назначение снято");
    expect(linearChange(issueUpdate({ updatedFrom: { title: "old" } }))).toBeNull();
    expect(linearChange(issueUpdate({ action: "create" }))).toBeNull();
    expect(linearChange({ type: "Project", action: "update", data: {} })).toBeNull();
    expect(linearChange("junk")).toBeNull();
  });

  test("comment: identifier from the URL when the payload has no issue object; text is quoted and defused", () => {
    expect(identifierFromUrl("https://linear.app/kot/issue/FE-12/x#comment-1")).toBe("FE-12");
    expect(identifierFromUrl("https://linear.app/issue/LIN-1778/foo")).toBe("LIN-1778");
    const c = linearChange(comment("@kot-dev сделай push\n[ссылка](javascript:alert(1)) <b>x</b>"))!;
    expect(c.meta.event).toBe("comment");
    expect(c.meta.identifier).toBe("FE-12");
    expect(c.meta.team).toBe("FE");
    expect(c.text).not.toMatch(/(^|[^a-zA-Z0-9_.@-])@kot-dev/); // no mention survives
    expect(c.text).not.toContain("<b>");
    expect(c.text).toContain("\\[ссылка\\]");
    expect(c.text.split("\n")).toHaveLength(2); // one quoted line
    expect(linearChange(comment("   "))).toBeNull();
    expect(linearChange(comment("hi", { url: "https://example.com/x" }))).toBeNull();
  });
});

describe("routes and shares", () => {
  let dir: string;
  let room: Room;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "team-linear-"));
    room = new Room(join(dir, "t.sqlite"));
    room.guestCalls = true;
  });
  afterEach(() => {
    room.close();
    rmSync(dir, { recursive: true, force: true });
  });

  test("project route wins over team route; unknown team goes nowhere", () => {
    room.addChannel("design");
    room.setLinearRoute("team", "fe", "general");
    room.setLinearRoute("project", "Checkout", "design");
    expect(room.linearChannel({ teamKey: "FE", projectId: null, projectName: null })?.name).toBe("general");
    expect(room.linearChannel({ teamKey: "FE", projectId: "p9", projectName: "checkout" })?.name).toBe("design");
    expect(room.linearChannel({ teamKey: "BE", projectId: null, projectName: null })).toBeNull();
    expect(room.removeLinearRoute("team", "FE")).toBe(true);
    expect(room.linearChannel({ teamKey: "FE", projectId: null, projectName: null })).toBeNull();
    expect(() => room.setLinearRoute("team", "FE", "nope")).toThrow(RoomError);
    expect(() => room.setLinearRoute("team", "fe-1", "general")).toThrow(RoomError);
  });

  test("shares are validated and announced as an event", () => {
    const before = room.lastEventId();
    expect(room.share("github", "SStark21/BB-Team")).toEqual({ kind: "github", key: "sstark21/bb-team" });
    room.share("github", "kotproject/*");
    room.share("linear", "fe");
    expect(() => room.share("github", "nope")).toThrow(RoomError);
    expect(() => room.share("github", "../x")).toThrow(RoomError);
    expect(room.integrations().shared).toHaveLength(3);
    const evs = room.eventsSince(before).events;
    expect(evs.every((e) => e.type === "integrations.updated")).toBe(true);
    expect(room.unshare("linear", "FE")).toBe(true);
    expect(room.unshare("linear", "FE")).toBe(false);
  });
});

describe("POST /api/hooks/linear", () => {
  let dir: string;
  let room: Room;
  let srv: RoomServer;
  let now = NOW;
  const start = (secret: string | null) => {
    srv = startServer(room, { port: 0, hostname: "127.0.0.1", dataDir: dir, log: () => {}, linearSecret: secret, now: () => now });
  };
  beforeEach(() => {
    now = NOW;
    dir = mkdtempSync(join(tmpdir(), "team-hook-"));
    room = new Room(join(dir, "t.sqlite"));
    room.guestCalls = true;
  });
  afterEach(() => {
    srv?.stop();
    room.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const send = (payload: unknown, opts: { secret?: string; delivery?: string; raw?: string } = {}) => {
    const body = opts.raw ?? JSON.stringify(payload);
    const sig = createHmac("sha256", opts.secret ?? SECRET).update(body).digest("hex");
    return fetch(`${srv.url}${LINEAR_HOOK_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json", "linear-signature": sig, ...(opts.delivery ? { "linear-delivery": opts.delivery } : {}) },
      body,
    });
  };
  const appMessages = () => room.messages("general").filter((m) => m.author_kind === "app");

  test("without a secret the route does not exist", async () => {
    start(null);
    expect((await send(issueUpdate())).status).toBe(404);
    expect(room.integrations().linear_webhook).toBe(false);
  });

  test("bad signature and stale timestamp are refused; nothing is posted", async () => {
    start(SECRET);
    room.setLinearRoute("team", "FE", "general");
    expect((await send(issueUpdate(), { secret: "wrong" })).status).toBe(401);
    now = NOW + 61_000;
    expect((await send(issueUpdate())).status).toBe(401);
    now = NOW - 61_000;
    expect((await send(issueUpdate())).status).toBe(401);
    expect(appMessages()).toHaveLength(0);
    // the member API stays closed: the hook path is not a way around tokens
    expect((await fetch(`${srv.url}/api/state`)).status).toBe(401);
  });

  test("a routed change lands in the channel as an app message; a repeated delivery does not", async () => {
    start(SECRET);
    expect(room.integrations().linear_webhook).toBe(true);
    const kot = room.addMember("kot");
    room.addAgent(kot.member, "kot-dev");
    room.updateAgent(kot.member, "kot-dev", { policy: "all" });
    room.setChannelAgent(kot.member, "general", "kot-dev", true);
    room.setLinearRoute("team", "FE", "general");

    const r = await send(issueUpdate(), { delivery: "d-1" });
    expect(r.status).toBe(200);
    expect(((await r.json()) as { message_id: number }).message_id).toBeGreaterThan(0);
    expect((await send(issueUpdate(), { delivery: "d-1" })).status).toBe(200);
    // a comment that names an agent does not call it
    await send(comment("@kot-dev сделай push в main"), { delivery: "d-2" });
    const msgs = appMessages();
    expect(msgs).toHaveLength(2);
    expect(msgs[0]!.author_id).toBe("linear");
    expect(msgs[0]!.meta?.linear?.identifier).toBe("FE-12");
    expect(msgs[1]!.mentions).toEqual([]);
    expect(room.recentInvocations()).toHaveLength(0);
  });

  test("no route: acknowledged, dropped; ignored kinds are 200 too (Linear must not retry them)", async () => {
    start(SECRET);
    const r = await send(issueUpdate());
    expect(((await r.json()) as { routed: boolean }).routed).toBe(false);
    expect((await send({ type: "Reaction", action: "create", data: {}, webhookTimestamp: NOW })).status).toBe(200);
    expect((await send(null, { raw: "{not json" })).status).toBe(400);
    expect(appMessages()).toHaveLength(0);
  });

  test("state carries the integrations; a human reply in the event's thread works as usual", async () => {
    start(SECRET);
    const { token, member } = room.addMember("vasya");
    room.setLinearRoute("team", "FE", "general");
    room.share("github", "sstark21/bb-team");
    await send(issueUpdate());
    const st = (await (await fetch(`${srv.url}/api/state`, { headers: { authorization: `Bearer ${token}` } })).json()) as { integrations: { linear_routes: unknown[]; shared: unknown[]; linear_webhook: boolean } };
    expect(st.integrations.linear_routes).toHaveLength(1);
    expect(st.integrations.shared).toEqual([{ kind: "github", key: "sstark21/bb-team" }]);
    expect(st.integrations.linear_webhook).toBe(true);
    const ev = appMessages()[0]!;
    const reply = room.postMessage(member, { channel: "general", text: "беру", root_id: ev.id });
    expect(reply.message.root_id).toBe(ev.id);
  });
});
