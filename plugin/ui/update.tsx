// Self-update on the «Команда» page: a quiet line above the feed when there is
// something to say (a new version, an update in progress, its result), and the
// version with the "update automatically" switch at the bottom of the sidebar.
import { useState } from "react";
import type { TeamState } from "../server";
import { btn, errText, type Rpc } from "./common";

type Update = TeamState["update"];
type Action = "apply" | "check" | "auto-on" | "auto-off" | "dismiss";

function useUpdateAction(rpc: Rpc, reload: () => void) {
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const run = (action: Action) => {
    setBusy(true);
    rpc
      .call("update", { action })
      .then(
        (r) => setNote(r.message || null),
        // the plugin restarts while it updates: the call may be cut off, the next state tells the result
        (e) => setNote(action === "apply" ? "плагин перезапускается…" : errText(e)),
      )
      .finally(() => (setBusy(false), reload()));
  };
  return { busy, note, run };
}

export function UpdateBanner({ update: u, upgradeNeeded, minVersion, rpc, reload }: { update: Update; upgradeNeeded: boolean; minVersion: string | null; rpc: Rpc; reload: () => void }) {
  const { busy, note, run } = useUpdateAction(rpc, reload);
  const line = "flex items-center gap-2 px-4 py-1 text-xs";
  if (u.state === "updating")
    return <div className={`${line} bg-blue-500/10`}>Обновляю плагин до {u.target}… Страница обновится сама.</div>;
  // a success is old news once a newer version is out; a failure stays (with «Повторить»)
  if (u.result && !(u.result.ok && u.state === "available")) {
    const retry = !u.result.ok && u.state === "available";
    return (
      <div className={`${line} ${u.result.ok ? "bg-green-500/10" : "bg-red-500/10"}`}>
        <span className="min-w-0 flex-1 truncate" title={u.result.text}>
          {u.result.ok ? "✓ " : ""}
          {u.result.text}
          {u.result.ok ? "" : ". Подробности: bb plugin logs team"}
        </span>
        {retry ? (
          <button type="button" className={btn} disabled={busy} onClick={() => run("apply")}>
            Повторить
          </button>
        ) : null}
        <button type="button" className="px-1 text-muted-foreground hover:text-foreground" title="Скрыть" onClick={() => run("dismiss")}>
          ✕
        </button>
      </div>
    );
  }
  if (u.state === "available")
    return (
      <div className={`${line} bg-muted/60`}>
        <span className="flex-1">
          Доступна версия плагина {u.target} (у вас {u.installed}).
          {u.queued ? " Обновлю, как только закончится вызов агента или отправка." : ""}
          {note && !u.queued ? ` ${note}` : ""}
          {u.note ? ` ${u.note}` : ""}
        </span>
        <button type="button" className={btn} disabled={busy || u.queued} onClick={() => run("apply")}>
          {busy ? "Обновляю…" : "Обновить"}
        </button>
      </div>
    );
  if (u.state === "dev" && u.note) return <div className={`${line} text-muted-foreground`}>{u.note}</div>;
  if (upgradeNeeded)
    return (
      <div className={`${line} bg-yellow-500/10`}>
        Сервер ждёт плагин {minVersion ?? "новее"} или новее{u.note ? `: ${u.note}` : u.source === "git" ? ": bb plugin update team" : ""}
      </div>
    );
  return null;
}

/** Bottom of the sidebar: the version, a mark when a newer one is available, the automatic switch. */
export function UpdateFooter({ update: u, rpc, reload }: { update: Update; rpc: Rpc; reload: () => void }) {
  const { busy, run } = useUpdateAction(rpc, reload);
  const managed = u.source === "archive" || u.source === "git";
  const title =
    u.source === "dev" ? "dev-установка: обновление — git pull и bb plugin reload team" : u.recommended ? `сервер комнаты раздаёт ${u.recommended}` : "сервер комнаты не сообщает версию плагина";
  return (
    <div className="mt-auto space-y-1 border-t border-border px-2 pt-2 text-[11px] text-muted-foreground">
      <div title={title}>
        Плагин {u.installed}
        {u.source === "dev" ? " · dev" : ""}
        {u.state === "available" || u.state === "updating" ? <span className="ml-1 rounded bg-primary px-1 text-primary-foreground">↑ {u.target}</span> : null}
      </div>
      {managed ? (
        <label className="flex cursor-pointer items-center gap-1.5">
          <input type="checkbox" checked={u.auto} disabled={busy} onChange={(e) => run(e.target.checked ? "auto-on" : "auto-off")} />
          обновлять автоматически
        </label>
      ) : null}
    </div>
  );
}
