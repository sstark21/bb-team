// The thread panel on the right.
import { useEffect, useState } from "react";
import type { PageCall, PageCardData, PageInvocation, PageMessage, PageTask } from "../server";
import { btn, errText, plural, type Mentionable, type Rpc } from "./common";
import { Composer } from "./composer";
import { Feed, MessageView } from "./feed";
import { AfterCall } from "./calls";
import { TaskBar } from "./tasks";

export function ThreadPanel({ rpc, rootId, channel, mentionables, disabled, onClose, version, agents, linear, meId }: { rpc: Rpc; rootId: number; channel: string; mentionables: Mentionable[]; disabled: boolean; onClose: () => void; version: number; agents: string[]; linear: boolean; meId?: string }) {
  const [data, setData] = useState<{ messages: PageMessage[]; invocations: PageInvocation[]; cards: Record<string, PageCardData>; task: PageTask | null; call: PageCall | null } | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    rpc.call("thread", { rootId }).then(setData, (e) => setError(errText(e)));
  }, [rpc, rootId, version]);
  const [root, ...replies] = data?.messages ?? [];
  return (
    <div className="flex h-full min-h-0 w-[26rem] shrink-0 flex-col border-l border-border">
      <div className="flex items-center justify-between border-b border-border px-3 py-2">
        <div className="text-sm font-semibold">Ветка</div>
        <button type="button" className={btn} onClick={onClose}>
          Закрыть
        </button>
      </div>
      {data ? <TaskBar rpc={rpc} rootId={rootId} task={data.task} agents={agents} /> : null}
      {data?.call ? <AfterCall key={rootId} rpc={rpc} rootId={rootId} messages={data.messages} /> : null}
      <div className="min-h-0 flex-1 overflow-y-auto px-1 py-2">
        {error ? <div className="p-3 text-xs text-destructive">{error}</div> : null}
        {root ? <MessageView m={root} rpc={rpc} cards={data!.cards} invocations={data!.invocations.filter((i) => i.message_id === root.id)} compact linear={linear} meId={meId} /> : null}
        {replies.length ? (
          <div className="my-1 flex items-center gap-2 px-2 text-xs text-muted-foreground">
            {replies.length} {plural(replies.length, "ответ", "ответа", "ответов")}
            <div className="h-px flex-1 bg-border" />
          </div>
        ) : null}
        <Feed messages={replies} invocations={data?.invocations ?? []} cards={data?.cards ?? {}} rpc={rpc} linear={linear} meId={meId} />
      </div>
      <Composer rpc={rpc} channel={channel} rootId={rootId} mentionables={mentionables} disabled={disabled} placeholder={linear ? "Ответить в ветке… (@ — упомянуть, /linear [КОМАНДА] [заголовок] — задача из первого сообщения)" : "Ответить в ветке… (@ — упомянуть человека или агента)"} />
    </div>
  );
}

