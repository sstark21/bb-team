// GitHub and Linear cards under a message, and the «→ Linear» dialog.
// Cards are resolved by this person's bb with their own credentials; a link
// they cannot open shows as a muted line, never with someone else's data.
import { useEffect, useState } from "react";
import { UrlLink } from "@get-bb/plugin-sdk/app";
import type { PageCardData } from "../server";
import { btn, btnPrimary, errText, type Rpc } from "./common";

const toneClass: Record<NonNullable<PageCardData["tone"]>, string> = {
  open: "border-l-green-600 text-green-700 dark:text-green-400",
  progress: "border-l-amber-500 text-amber-700 dark:text-amber-400",
  done: "border-l-violet-600 text-violet-700 dark:text-violet-400",
  merged: "border-l-purple-600 text-purple-700 dark:text-purple-400",
  closed: "border-l-red-600 text-red-700 dark:text-red-400",
  draft: "border-l-zinc-400 text-muted-foreground",
  neutral: "border-l-zinc-400 text-muted-foreground",
};
const stateText: Record<string, string> = { open: "открыт", closed: "закрыт", merged: "влит", draft: "черновик", "closed: not planned": "закрыт: не будет" };
const kindIcon = (c: PageCardData) => (c.kind === "linear" ? "◇" : c.kind === "pr" ? "⇄" : c.kind === "commit" ? "◉" : "◎");
const kindName = (c: PageCardData) => (c.kind === "linear" ? "Linear" : c.kind === "pr" ? "PR" : c.kind === "commit" ? "коммит" : "issue");

function Ci({ c }: { c: PageCardData }) {
  if (!c.ci) return null;
  const [mark, cls, title] =
    c.ci === "success" ? ["✓ CI", "text-green-700 dark:text-green-400", "проверки прошли"] : c.ci === "failure" ? ["✗ CI", "text-red-700 dark:text-red-400", `упали: ${c.ci_failed.join(", ")}`] : ["● CI", "text-amber-600", "проверки идут"];
  return (
    <span className={`font-medium ${cls}`} title={title}>
      {mark}
    </span>
  );
}

export function LinkCard({ c }: { c: PageCardData }) {
  // Without a Linear key the integration is off: the link in the text is enough.
  if (c.kind === "linear" && c.status === "unconfigured") return null;
  if (c.status !== "ok")
    return (
      <div className="flex max-w-xl items-baseline gap-1.5 text-xs text-muted-foreground" title={c.error ?? undefined}>
        <span aria-hidden>{c.status === "no_access" ? "🔒" : c.status === "unconfigured" ? "◇" : "⚠"}</span>
        <span className="font-medium">{c.label}</span>
        <span className="truncate">— {c.error ?? "нет данных"}</span>
      </div>
    );
  const tone = toneClass[c.tone ?? "neutral"];
  const meta = [
    c.author ? `@${c.author}` : null,
    c.assignee ? `→ ${c.assignee}` : null,
    c.branch,
    c.project,
    c.priority && c.priority !== "No priority" ? c.priority : null,
    ...c.labels.slice(0, 3),
  ].filter(Boolean);
  return (
    <div className={`max-w-xl rounded-md border border-border border-l-4 bg-muted/20 px-2.5 py-1.5 text-xs ${tone.split(" ")[0]}`}>
      <div className="flex items-baseline gap-2">
        <span aria-hidden className="text-muted-foreground">
          {kindIcon(c)}
        </span>
        <span className="text-muted-foreground">{kindName(c)}</span>
        <span className="font-mono text-[11px] text-muted-foreground">{c.label}</span>
        {c.state ? <span className={`font-medium ${tone.split(" ").slice(1).join(" ")}`}>{stateText[c.state] ?? c.state}</span> : null}
        <Ci c={c} />
        {c.private ? (
          <span className="text-muted-foreground" title="приватное: видно только тем, у кого есть доступ">
            🔒
          </span>
        ) : null}
      </div>
      {c.title ? (
        <div className="mt-0.5 truncate text-sm font-medium text-foreground">
          {c.url ? (
            <UrlLink href={c.url} target="_blank" className="hover:underline">
              {c.title}
            </UrlLink>
          ) : (
            c.title
          )}
        </div>
      ) : null}
      {meta.length ? <div className="mt-0.5 truncate text-muted-foreground">{meta.join(" · ")}</div> : null}
    </div>
  );
}

export function LinkCards({ refs, cards }: { refs: string[]; cards: Record<string, PageCardData> }) {
  const list = refs.map((k) => cards[k]).filter((c): c is PageCardData => !!c);
  if (!list.length) return null;
  return (
    <div className="mt-1 flex flex-col gap-1">
      {list.map((c) => (
        <LinkCard key={c.key} c={c} />
      ))}
    </div>
  );
}

/** «→ Linear»: a person turns a message into an issue with their own Linear key. */
export function IssueDialog({ rpc, messageId, onClose }: { rpc: Rpc; messageId: number; onClose: () => void }) {
  const [draft, setDraft] = useState<{ teams: { id: string; key: string; name: string }[]; teamId: string; title: string; description: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<{ identifier: string; url: string } | null>(null);
  useEffect(() => {
    rpc.call("issueDraft", { messageId }).then(
      (d) => setDraft({ ...d, teamId: d.teamId ?? d.teams[0]?.id ?? "" }),
      (e) => setError(errText(e)),
    );
  }, [rpc, messageId]);
  const create = async () => {
    if (!draft) return;
    setBusy(true);
    setError(null);
    try {
      setDone(await rpc.call("createIssue", { messageId, teamId: draft.teamId, title: draft.title, description: draft.description }));
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/30 p-4" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="w-full max-w-lg space-y-3 rounded-lg border border-border bg-background p-4 shadow-lg">
        <div className="text-sm font-semibold">Задача Linear из сообщения {messageId}</div>
        {done ? (
          <div className="space-y-3 text-sm">
            <div>
              Создана{" "}
              <UrlLink href={done.url} target="_blank" className="font-medium text-primary hover:underline">
                {done.identifier}
              </UrlLink>
              . Ссылка на неё — в ветке сообщения.
            </div>
            <div className="flex justify-end">
              <button type="button" className={btnPrimary} onClick={onClose}>
                Готово
              </button>
            </div>
          </div>
        ) : draft ? (
          <>
            <label className="block space-y-1 text-xs">
              <span className="text-muted-foreground">Команда</span>
              <select className="w-full rounded-md border border-border bg-background px-2 py-1 text-sm" value={draft.teamId} onChange={(e) => setDraft({ ...draft, teamId: e.target.value })}>
                {draft.teams.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.key} · {t.name}
                  </option>
                ))}
              </select>
            </label>
            <label className="block space-y-1 text-xs">
              <span className="text-muted-foreground">Заголовок</span>
              <input className="w-full rounded-md border border-border bg-background px-2 py-1 text-sm" value={draft.title} maxLength={255} onChange={(e) => setDraft({ ...draft, title: e.target.value })} />
            </label>
            <label className="block space-y-1 text-xs">
              <span className="text-muted-foreground">Описание (ссылка на сообщение — в конце)</span>
              <textarea className="h-40 w-full resize-y rounded-md border border-border bg-background px-2 py-1 font-mono text-xs" value={draft.description} onChange={(e) => setDraft({ ...draft, description: e.target.value })} />
            </label>
            {error ? <div className="text-xs text-destructive">{error}</div> : null}
            <div className="flex justify-end gap-2">
              <button type="button" className={btn} onClick={onClose}>
                Отмена
              </button>
              <button type="button" className={btnPrimary} disabled={busy || !draft.teamId || !draft.title.trim()} onClick={() => void create()}>
                {busy ? "Создаю…" : "Создать задачу"}
              </button>
            </div>
          </>
        ) : (
          <div className="space-y-3 text-sm">
            <div className={error ? "text-destructive" : "text-muted-foreground"}>{error ?? "Загружаю команды Linear…"}</div>
            <div className="flex justify-end">
              <button type="button" className={btn} onClick={onClose}>
                Закрыть
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
