// findTurn — the real function plugin/server.ts uses — against synthetic event
// logs shaped like the SDK's thread events: provider retries, steering, paging.
import { describe, expect, test } from "bun:test";
import { findTurn, type ListEvents, type TurnEvent } from "./turns";

const INV = "inv_00112233aabbccdd";
const list =
  (events: TurnEvent[]): ListEvents =>
  async ({ afterSeq, limit, types }) =>
    events.filter((e) => e.seq > afterSeq && types.includes(e.type)).slice(0, limit);
const req = (seq: number, id: string, text: string, extra: Record<string, unknown> = {}): TurnEvent => ({ seq, createdAt: seq * 1000, type: "client/turn/requested", scope: { kind: "thread" }, data: { requestId: id, input: [{ type: "text", text }], ...extra } });
const rej = (seq: number, id: string): TurnEvent => ({ seq, createdAt: seq * 1000, type: "client/turn/rejected", scope: { kind: "thread" }, data: { requestId: id, message: "provider unavailable", reason: "x" } });
const acc = (seq: number, id: string, turn: string): TurnEvent => ({ seq, createdAt: seq * 1000, type: "turn/input/accepted", scope: { kind: "turn", turnId: turn }, data: { clientRequestId: id } });
const msg = (seq: number, turn: string, text: string): TurnEvent => ({ seq, createdAt: seq * 1000, type: "item/completed", scope: { kind: "turn", turnId: turn }, data: { item: { type: "agentMessage", text } } });
const done = (seq: number, turn: string, status = "completed"): TurnEvent => ({ seq, createdAt: seq * 1000, type: "turn/completed", scope: { kind: "turn", turnId: turn }, data: { status } });

describe("provider retries", () => {
  test("accepted input failed, provider-retry sent 'Please continue.': the call gets the real answer", async () => {
    const log = [req(1, "r1", `call ${INV}`), acc(2, "r1", "t1"), done(3, "t1", "failed"), req(4, "r2", "Please continue.", { retryOfRequestId: "r1" }), acc(5, "r2", "t2"), msg(6, "t2", "REAL ANSWER"), done(7, "t2")];
    expect(await findTurn(list(log), INV, 0)).toEqual({ state: "done", text: "REAL ANSWER" });
  });

  test("before the retry arrives the call is failed with the failed request id (to ask provider-retry)", async () => {
    const log = [req(1, "r1", `call ${INV}`), acc(2, "r1", "t1"), done(3, "t1", "failed")];
    expect(await findTurn(list(log), INV, 0)).toEqual({ state: "failed", error: "ход агента завершился: failed", requestId: "r1", at: 3000 });
  });

  test("unaccepted input re-sent as a new request: the call follows the chain, not stuck in 'requested'", async () => {
    const log = [req(1, "r1", `call ${INV}`), req(2, "r2", `call ${INV}`, { retryOfRequestId: "r1" }), acc(3, "r2", "t1"), msg(4, "t1", "REAL ANSWER"), done(5, "t1")];
    expect(await findTurn(list(log), INV, 0)).toEqual({ state: "done", text: "REAL ANSWER" });
  });

  test("a chain of several retries, the last one wins", async () => {
    const log = [
      req(1, "r1", `call ${INV}`),
      acc(2, "r1", "t1"),
      done(3, "t1", "failed"),
      req(4, "r2", "Please continue.", { retryOfRequestId: "r1" }),
      acc(5, "r2", "t2"),
      done(6, "t2", "failed"),
      req(7, "r3", "Please continue.", { retryOfRequestId: "r2" }),
      acc(8, "r3", "t3"),
      msg(9, "t3", "third time"),
      done(10, "t3"),
    ];
    expect(await findTurn(list(log), INV, 0)).toEqual({ state: "done", text: "third time" });
  });

  test("a rejected request that is retried continues; a rejection with no retry is a failure", async () => {
    const retried = [req(1, "r1", `call ${INV}`), rej(2, "r1"), req(3, "r2", `call ${INV}`, { retryOfRequestId: "r1" }), acc(4, "r2", "t1")];
    expect((await findTurn(list(retried), INV, 0)).state).toBe("running");
    const rejected = [req(1, "r1", `call ${INV}`), rej(2, "r1")];
    expect(await findTurn(list(rejected), INV, 0)).toMatchObject({ state: "failed", requestId: "r1" });
  });

  test("a retry of someone else's request is not ours", async () => {
    const log = [req(1, "r1", `call ${INV}`), acc(2, "r1", "t1"), msg(3, "t1", "ours"), done(4, "t1"), req(5, "rx", "owner"), req(6, "ry", "Please continue.", { retryOfRequestId: "rx" })];
    expect(await findTurn(list(log), INV, 0)).toEqual({ state: "done", text: "ours" });
  });
});

describe("other people's input", () => {
  test("the owner's message steered into the call's turn: the answer is mixed and not published", async () => {
    const log = [req(1, "r1", `call ${INV}`), acc(2, "r1", "t1"), req(3, "own", "мой личный вопрос"), acc(4, "own", "t1"), msg(5, "t1", "ответ на оба"), done(6, "t1")];
    expect(await findTurn(list(log), INV, 0)).toEqual({ state: "mixed" });
  });

  test("the call grouped into the owner's turn is mixed too", async () => {
    const log = [req(1, "own", "мой вопрос"), req(2, "r1", `call ${INV}`), acc(3, "own", "t1"), acc(4, "r1", "t1"), msg(5, "t1", "ответ на оба"), done(6, "t1")];
    expect(await findTurn(list(log), INV, 0)).toEqual({ state: "mixed" });
  });

  test("the owner's separate turn before and after is ignored", async () => {
    const log = [req(1, "own1", "до"), acc(2, "own1", "t0"), msg(3, "t0", "личное"), done(4, "t0"), req(5, "r1", `call ${INV}`), acc(6, "r1", "t1"), msg(7, "t1", "ответ"), done(8, "t1"), req(9, "own2", "после"), acc(10, "own2", "t2")];
    expect(await findTurn(list(log), INV, 0)).toEqual({ state: "done", text: "ответ" });
  });
});

describe("states and paging", () => {
  test("absent, requested, running", async () => {
    expect(await findTurn(list([]), INV, 0)).toEqual({ state: "absent" });
    expect(await findTurn(list([req(1, "r1", `call ${INV}`)]), INV, 0)).toEqual({ state: "requested", lastAt: 1000 });
    expect(await findTurn(list([req(1, "r1", `call ${INV}`), acc(2, "r1", "t1"), msg(3, "t1", "…")]), INV, 0)).toEqual({ state: "running", lastAt: 3000 });
  });

  test("only events after the marker count", async () => {
    const log = [req(1, "r1", `call ${INV}`), acc(2, "r1", "t1"), done(3, "t1")];
    expect(await findTurn(list(log), INV, 3)).toEqual({ state: "absent" });
  });

  test("paging terminates and keeps the last message with more than 100 events", async () => {
    const log: TurnEvent[] = [req(1, "r1", `call ${INV}`), acc(2, "r1", "t1")];
    for (let i = 0; i < 350; i++) log.push(msg(3 + i, "t1", `m${i}`));
    log.push(done(400, "t1"));
    expect(await findTurn(list(log), INV, 0)).toEqual({ state: "done", text: "m349" });
  });
});
