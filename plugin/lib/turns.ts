// Where a call's own turn stands, read from the bb thread's event log.
//
// The call's request is the `client/turn/requested` whose input carries the
// call id. bb may run it again: provider-retry re-sends input the provider
// never accepted, or queues "Please continue." after an accepted turn failed.
// Both are new requests with `retryOfRequestId` pointing at the previous one,
// so the call owns the whole chain. The answer is the last agent message of
// the turn that accepted a request of the chain and completed. If another
// request (the owner's, steered or grouped into the same turn) was accepted
// into that turn, the answer is mixed and is not published automatically.

/** The event rows this module reads (a subset of the SDK's ThreadEventRow). */
export type TurnEvent = { seq: number; type: string; createdAt?: number; scope?: { kind: string; turnId?: string }; data: Record<string, unknown> };
export type ListEvents = (args: { afterSeq: number; limit: number; types: string[] }) => Promise<TurnEvent[]>;

export type TurnState =
  /** no request with this call's id yet */
  | { state: "absent" }
  /** requested, not accepted by a turn yet (queued, or waiting to be re-sent) */
  | { state: "requested"; lastAt: number }
  /** a turn accepted the request and works */
  | { state: "running"; lastAt: number }
  | { state: "done"; text: string | null }
  /** the last attempt failed and no retry has been requested yet */
  | { state: "failed"; error: string; requestId: string; at: number }
  /** the turn also answered input that is not this call's (the owner's) */
  | { state: "mixed" };

export const TURN_EVENT_TYPES = ["client/turn/requested", "client/turn/rejected", "turn/input/accepted", "item/completed", "turn/completed"];
/** bb's maximum page of thread events. */
export const EVENT_PAGE = 100;

export async function findTurn(list: ListEvents, invocationId: string, afterSeq: number): Promise<TurnState> {
  const ours = new Set<string>();
  const acceptedInto = new Map<string, string[]>(); // turnId → request ids it accepted
  let turnId: string | null = null; // the turn that works on our latest request
  let text: string | null = null;
  let lastAt = 0;
  let failed: { error: string; requestId: string; at: number } | null = null;
  let cursor = afterSeq;
  for (;;) {
    const page = await list({ afterSeq: cursor, limit: EVENT_PAGE, types: TURN_EVENT_TYPES });
    for (const e of page) {
      cursor = e.seq;
      const d = e.data;
      const at = e.createdAt ?? 0;
      const tid = e.scope?.kind === "turn" ? (e.scope.turnId ?? null) : null;
      switch (e.type) {
        case "client/turn/requested": {
          const rid = String(d.requestId);
          if (!ours.size && JSON.stringify(d.input ?? "").includes(invocationId)) {
            ours.add(rid);
            lastAt = at;
          } else if (typeof d.retryOfRequestId === "string" && ours.has(d.retryOfRequestId)) {
            ours.add(rid); // a retry of our request: the chain goes on
            failed = null;
            lastAt = at;
          }
          break;
        }
        case "client/turn/rejected":
          if (ours.has(String(d.requestId))) failed = { error: `bb отклонил запрос: ${String(d.message ?? d.reason ?? "")}`, requestId: String(d.requestId), at };
          break;
        case "turn/input/accepted": {
          const rid = String(d.clientRequestId);
          if (tid) acceptedInto.set(tid, [...(acceptedInto.get(tid) ?? []), rid]);
          if (ours.has(rid) && tid && tid !== turnId) {
            turnId = tid;
            text = null;
            lastAt = at;
          }
          break;
        }
        case "item/completed":
          if (turnId && tid === turnId) {
            const item = d.item as { type?: string; text?: string } | undefined;
            if (item?.type === "agentMessage" && typeof item.text === "string") text = item.text;
            lastAt = at;
          }
          break;
        case "turn/completed":
          if (turnId && tid === turnId) {
            const accepted = acceptedInto.get(turnId) ?? [];
            if (d.status === "completed") return accepted.some((r) => !ours.has(r)) ? { state: "mixed" } : { state: "done", text };
            failed = { error: `ход агента завершился: ${String(d.status)}`, requestId: [...accepted].reverse().find((r) => ours.has(r)) ?? [...ours].at(-1)!, at };
            turnId = null;
            lastAt = at;
          }
          break;
      }
    }
    if (page.length < EVENT_PAGE) break;
  }
  if (failed) return { state: "failed", ...failed };
  if (!ours.size) return { state: "absent" };
  return turnId ? { state: "running", lastAt } : { state: "requested", lastAt };
}
