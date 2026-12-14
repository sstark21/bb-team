// Task status of a thread and «Отдать моему агенту».
import { useState } from "react";
import type { PageTask } from "../server";
import { btn, btnPrimary, errText, type Rpc } from "./common";

const label: Record<PageTask["status"], string> = { taken: "взято", in_progress: "в работе", done: "готово" };
const tone: Record<PageTask["status"], string> = {
  taken: "bg-amber-500/15 text-amber-700 dark:text-amber-300",
  in_progress: "bg-sky-500/15 text-sky-700 dark:text-sky-300",
  done: "bg-green-500/15 text-green-700 dark:text-green-300",
};

export function TaskChip({ task }: { task: PageTask }) {
  return (
    <span className={`rounded px-1.5 text-[11px] font-medium ${tone[task.status]}`} title={task.agent ? `отдано агенту @${task.agent}` : undefined}>
      {label[task.status]} @{task.assignee}
      {task.agent ? ` · ✦${task.agent}` : ""}
    </span>
  );
}

/** One press per action; an error is shown next to the buttons. */
function useAction() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    fn()
      .catch((e) => setError(errText(e)))
      .finally(() => setBusy(false));
  };
  return { busy, error, run };
}

export function AssignButton({ rpc, messageId, agents, primary }: { rpc: Rpc; messageId: number; agents: string[]; primary?: boolean }) {
  const { busy, error, run } = useAction();
  if (!agents.length) return null;
  const give = (handle: string) => run(() => rpc.call("assignAgent", { messageId, handle }));
  const cls = primary ? btnPrimary : "text-xs text-muted-foreground hover:text-foreground disabled:opacity-50";
  return (
    <span className="inline-flex items-baseline gap-2">
      {agents.length === 1 ? (
        <button type="button" disabled={busy} className={cls} title={`@${agents[0]} получит всю ветку, включая чужие сообщения и файлы, и будет работать с вашими правами`} onClick={() => give(agents[0]!)}>
          Отдать моему агенту
        </button>
      ) : (
        <select
          disabled={busy}
          value=""
          aria-label="Отдать моему агенту"
          className="rounded-md border border-border bg-background px-1 py-0.5 text-xs"
          onChange={(e) => e.target.value && give(e.target.value)}
        >
          <option value="">Отдать моему агенту…</option>
          {agents.map((a) => (
            <option key={a} value={a}>
              @{a}
            </option>
          ))}
        </select>
      )}
      {error ? <span className="text-xs text-destructive">{error}</span> : null}
    </span>
  );
}

/** The task controls of an open thread. */
export function TaskBar({ rpc, rootId, task, agents }: { rpc: Rpc; rootId: number; task: PageTask | null; agents: string[] }) {
  const { busy, error, run } = useAction();
  const set = (action: "take" | "start" | "done" | "drop") => run(() => rpc.call("setTask", { messageId: rootId, action }));
  return (
    <div className="flex flex-wrap items-center gap-2 border-b border-border px-3 py-2">
      {task ? <TaskChip task={task} /> : <span className="text-xs text-muted-foreground">не задание</span>}
      {!task || !task.mine || task.status === "done" ? (
        <button type="button" disabled={busy} className={btn} onClick={() => set("take")}>
          Беру
        </button>
      ) : null}
      {task && task.status !== "in_progress" && task.status !== "done" ? (
        <button type="button" disabled={busy} className={btn} onClick={() => set("start")}>
          В работе
        </button>
      ) : null}
      {task && task.status !== "done" ? (
        <button type="button" disabled={busy} className={btn} onClick={() => set("done")}>
          Готово
        </button>
      ) : null}
      {task ? (
        <button type="button" disabled={busy} className={btn} onClick={() => set("drop")}>
          Снять
        </button>
      ) : null}
      <AssignButton rpc={rpc} messageId={rootId} agents={agents} primary />
      {error ? <span className="w-full text-xs text-destructive">{error}</span> : null}
    </div>
  );
}
