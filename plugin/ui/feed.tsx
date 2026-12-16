// Messages: file chips, one message as a chat bubble, the feed with series and date separators.
import { useEffect, useRef, useState } from "react";
import type { CSSProperties } from "react";
import { Markdown, UrlLink } from "@get-bb/plugin-sdk/app";
import { isMarkdownFile } from "../lib/protocol";
import type { PageCall, PageCardData, PageInvocation, PageMessage, PageTask } from "../server";
import { CallCard } from "./calls";
import { AssignButton, TaskChip } from "./tasks";
import { IssueDialog, LinkCards } from "./cards";
import { dayLabel, nameHue, seriesPositions, type Position } from "../lib/bubbles";
import { btn, btnPrimary, errText, invocationText, plural, sizeText, time, type FileMeta, type Rpc } from "./common";

const fileCache = new Map<string, Promise<{ name: string; mime: string; dataBase64: string }>>();
function fetchFile(rpc: Rpc, id: string) {
  if (!fileCache.has(id)) fileCache.set(id, rpc.call("file", { id }).catch((e) => (fileCache.delete(id), Promise.reject(e))));
  return fileCache.get(id)!;
}

const MD_PREVIEW_LIMIT = 512 * 1024;

/** A .md attachment: a card with name and size; the body renders on demand (big files are not read until asked). */
function MarkdownCard({ f, rpc, download, busy }: { f: FileMeta; rpc: Rpc; download: () => void; busy: boolean }) {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const tooBig = f.size > MD_PREVIEW_LIMIT;
  const toggle = async () => {
    setOpen(!open);
    if (open || text !== null) return;
    try {
      const r = await fetchFile(rpc, f.id);
      const bytes = Uint8Array.from(atob(r.dataBase64), (c) => c.charCodeAt(0));
      setText(new TextDecoder().decode(bytes));
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    }
  };
  return (
    <div className="min-w-0 max-w-full rounded-md border border-border bg-background/60 text-xs sm:min-w-64">
      <div className="flex items-center gap-2 px-2 py-1">
        <span aria-hidden>📝</span>
        <span className="max-w-[16rem] truncate font-medium">{f.name}</span>
        <span className="text-muted-foreground">{sizeText(f.size)}</span>
        <span className="ml-auto flex gap-3">
          {tooBig ? null : (
            <button type="button" onClick={() => void toggle()} className="text-muted-foreground hover:text-foreground">
              {open ? "свернуть" : "открыть"}
            </button>
          )}
          <button type="button" onClick={download} disabled={busy} className="text-muted-foreground hover:text-foreground">
            скачать
          </button>
        </span>
      </div>
      {tooBig ? <div className="border-t border-border px-2 py-1 text-muted-foreground">Файл больше 512 КБ: просмотр отключён, скачайте его.</div> : null}
      {open ? (
        <div className="max-h-96 overflow-y-auto border-t border-border px-3 py-2">
          {err ? <span className="text-destructive">{err}</span> : text === null ? <span className="text-muted-foreground">загружаю…</span> : <Markdown content={text} className="text-sm [overflow-wrap:anywhere] [&_pre]:max-w-full [&_pre]:overflow-x-auto [&_table]:block [&_table]:max-w-full [&_table]:overflow-x-auto" />}
        </div>
      ) : null}
    </div>
  );
}

function FileChip({ f, rpc }: { f: FileMeta; rpc: Rpc }) {
  const [img, setImg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const isImage = f.mime.startsWith("image/") && f.size < 8 * 1024 * 1024;
  useEffect(() => {
    if (isImage) fetchFile(rpc, f.id).then((r) => setImg(`data:${r.mime};base64,${r.dataBase64}`), () => setImg(null));
  }, [f.id, isImage, rpc]);
  const download = async () => {
    setBusy(true);
    try {
      const r = await fetchFile(rpc, f.id);
      const bytes = Uint8Array.from(atob(r.dataBase64), (c) => c.charCodeAt(0));
      const url = URL.createObjectURL(new Blob([bytes], { type: r.mime }));
      const a = document.createElement("a");
      a.href = url;
      a.download = r.name;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
    } finally {
      setBusy(false);
    }
  };
  if (isMarkdownFile(f)) return <MarkdownCard f={f} rpc={rpc} download={download} busy={busy} />;
  if (img)
    return (
      <button type="button" onClick={download} title={`${f.name} · скачать`} className="block">
        <img
          src={img}
          alt={f.name}
          className="max-h-56 max-w-xs rounded-md border border-border object-contain"
          onLoad={(e) => {
            // keep the feed pinned to the bottom when a late image grows it
            const sc = e.currentTarget.closest(".overflow-y-auto");
            if (sc && sc.scrollHeight - sc.scrollTop - sc.clientHeight < 400) sc.scrollTop = sc.scrollHeight;
          }}
        />
      </button>
    );
  return (
    <button type="button" onClick={download} disabled={busy} className="flex items-center gap-2 rounded-md border border-border px-2 py-1 text-xs hover:bg-muted">
      <span aria-hidden>📎</span>
      <span className="max-w-[16rem] truncate font-medium">{f.name}</span>
      <span className="text-muted-foreground">{sizeText(f.size)}</span>
    </button>
  );
}

// ------------------------------------------------------------------ messages

/** A stable per-person colour built from the theme: the hue is the person's, the lightness follows the theme's foreground. */
const hueVar = (id: string) => ({ "--h": String(nameHue(id)) }) as CSSProperties;
const nameColor = "[color:color-mix(in_srgb,hsl(var(--h)_75%_50%)_60%,var(--foreground))]";
const avatarColor = "[background:color-mix(in_srgb,hsl(var(--h)_75%_50%)_22%,var(--card))] [color:color-mix(in_srgb,hsl(var(--h)_75%_50%)_60%,var(--foreground))]";

function Avatar({ name, kind, id }: { name: string; kind: PageMessage["author_kind"]; id: string }) {
  const letter = name.replace(/^@/, "").slice(0, 1).toUpperCase();
  return (
    <div style={hueVar(`${kind}:${id}`)} className={`flex size-8 shrink-0 items-center justify-center rounded-full text-sm font-semibold ${avatarColor}`} aria-hidden>
      {kind === "agent" ? "✦" : kind === "app" ? "◇" : letter}
    </div>
  );
}

/** The agent's owner gives up on a stuck call; its branch goes on. */
function CancelButton({ id, rpc }: { id: string; rpc: Rpc }) {
  const [busy, setBusy] = useState(false);
  return (
    <button
      type="button"
      disabled={busy}
      className="rounded px-1 underline decoration-dotted hover:text-foreground disabled:opacity-50"
      title="Отменить вызов: тред агента остановится, следующие вызовы ветки пойдут дальше"
      onClick={() => {
        if (!window.confirm("Отменить этот вызов агента?")) return;
        setBusy(true);
        rpc.call("cancel", { invocationId: id }).finally(() => setBusy(false));
      }}
    >
      отменить
    </button>
  );
}


/** The owner turns a finished guest call's patch into a PR: reads the diff, confirms, the plugin does the rest. */
function PrButton({ id, rpc }: { id: string; rpc: Rpc }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" className="rounded px-1 underline decoration-dotted hover:text-foreground" title="Показать патч и сделать из него PR (ветка, коммит, push — вашими правами)" onClick={() => setOpen(true)}>
        Сделать PR
      </button>
      {open ? <PrDialog id={id} rpc={rpc} onClose={() => setOpen(false)} /> : null}
    </>
  );
}

function PrDialog({ id, rpc, onClose }: { id: string; rpc: Rpc; onClose: () => void }) {
  const [p, setP] = useState<{ agent: string; repo: string; base: string; title: string; stat: string; patch: string; truncated: boolean; blocked: string[]; binary: string[]; hash: string } | null>(null);
  const [title, setTitle] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    rpc.call("prPreview", { invocationId: id }).then(
      (d) => (setP(d), setTitle(d.title)),
      (e) => setError(errText(e)),
    );
  }, [rpc, id]);
  const create = async () => {
    if (!p) return;
    setBusy(true);
    setError(null);
    try {
      setUrl((await rpc.call("prCreate", { invocationId: id, hash: p.hash, title })).url);
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/30 p-4" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="flex max-h-[90vh] w-full max-w-3xl flex-col gap-3 rounded-lg border border-border bg-background p-4 text-foreground shadow-lg">
        <div className="text-sm font-semibold">PR из патча @{p?.agent ?? "агента"}</div>
        {url ? (
          <div className="space-y-3 text-sm">
            <div>
              PR создан:{" "}
              <UrlLink href={url} target="_blank" className="font-medium text-primary hover:underline">
                {url}
              </UrlLink>
              . Ссылка — и в ветке сообщения. Копия агента вернулась к ветке {p?.base}.
            </div>
            <div className="flex justify-end">
              <button type="button" className={btnPrimary} onClick={onClose}>
                Готово
              </button>
            </div>
          </div>
        ) : p ? (
          <>
            <div className="text-xs text-muted-foreground">
              Репозиторий {p.repo}, основа — {p.base}. Агент не запускал тесты. Плагин создаст ветку, один коммит от вашего git-имени, запушит её вашими правами и откроет PR через gh. Пуш запускает CI репозитория на этом коде: читайте diff как код, который выполнится.
            </div>
            <pre className="whitespace-pre-wrap rounded-md bg-muted/50 p-2 text-xs">{p.stat}</pre>
            <pre className="min-h-0 flex-1 overflow-auto rounded-md border border-border p-2 font-mono text-[11px] leading-snug">{p.patch}</pre>
            {p.binary.length ? <div className="text-xs text-destructive">В патче бинарные файлы ({p.binary.slice(0, 5).join(", ")}): их содержимого не видно, поэтому PR из такого патча не делается.</div> : null}
            {p.truncated ? <div className="text-xs text-destructive">Патч больше 200 КБ: прочитать его целиком здесь нельзя, поэтому PR из него не делается. Примите правки вручную: git -C &lt;копия&gt; diff HEAD.</div> : null}
            {p.blocked.length ? <div className="text-xs text-destructive">В патче скрытые или служебные файлы ({p.blocked.slice(0, 5).join(", ")}): такой патч в PR не уходит.</div> : null}
            <label className="block space-y-1 text-xs">
              <span className="text-muted-foreground">Заголовок PR</span>
              <input className="w-full rounded-md border border-border bg-background px-2 py-1 text-sm" value={title} maxLength={200} onChange={(e) => setTitle(e.target.value)} />
            </label>
            {error ? <div className="text-xs text-destructive">{error}</div> : null}
            <div className="flex justify-end gap-2">
              <button type="button" className={btn} onClick={onClose}>
                Отмена
              </button>
              <button type="button" className={btnPrimary} disabled={busy || !title.trim() || p.truncated || p.blocked.length > 0 || p.binary.length > 0} onClick={() => void create()}>
                {busy ? "Создаю…" : "Подтвердить и создать PR"}
              </button>
            </div>
          </>
        ) : (
          <div className="space-y-3 text-sm">
            <div className={error ? "text-destructive" : "text-muted-foreground"}>{error ?? "Читаю патч…"}</div>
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

/** The way out of «агент закрыт»: ask the owner (a colleague) or open the agent (the owner). */
function AccessActions({ a, rpc, messageId }: { a: NonNullable<PageMessage["access"]>; rpc: Rpc; messageId: number }) {
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const run = async (call: () => Promise<{ message: string }>) => {
    setBusy(true);
    try {
      setNote((await call()).message);
    } catch (e) {
      setNote(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  if (a.open) {
    return <div className="mt-1 text-xs text-muted-foreground">✓ @{a.agent} открыт для команды{a.state === "closed" && a.requester_is_me ? ": напишите ему ещё раз" : ""}</div>;
  }
  const mayAsk = a.state === "closed" && !a.owner_is_me;
  const mayOpen = a.owner_is_me;
  return (
    <div className="mt-1 flex flex-wrap items-center gap-2 text-xs">
      {mayAsk ? (
        <button type="button" disabled={busy} className={btnPrimary} onClick={() => void run(() => rpc.call("requestAccess", { handle: a.agent, messageId }))}>
          Попросить доступ
        </button>
      ) : null}
      {mayOpen ? (
        <button type="button" disabled={busy} className={btnPrimary} onClick={() => void run(() => rpc.call("openAgent", { handle: a.agent }))}>
          Открыть для команды
        </button>
      ) : null}
      {!mayAsk && !mayOpen ? <span className="text-muted-foreground">ждёт решения @{a.owner}</span> : null}
      {note ? <span className="text-muted-foreground">{note}</span> : null}
    </div>
  );
}

const SOLO: Position = { first: true, last: true, newDay: false };

/** Corners: the tail (a small corner) sits on the author's side of the last bubble of a series; inside a series the author's side is only slightly rounded. */
function bubbleShape(own: boolean, pos: Position) {
  const tail = own ? "rounded-br-sm" : "rounded-bl-sm";
  const soft = own ? "rounded-br-md" : "rounded-bl-md";
  const softTop = own ? "rounded-tr-md" : "rounded-tl-md";
  return `rounded-2xl ${pos.last ? tail : soft} ${pos.first ? "" : softTop}`;
}

export function MessageView({
  m,
  rpc,
  invocations,
  cards,
  onOpenThread,
  compact,
  task,
  call,
  agents = [],
  linear,
  meId,
  pos = SOLO,
}: {
  call?: PageCall | null;
  m: PageMessage;
  rpc: Rpc;
  invocations: PageInvocation[];
  cards: Record<string, PageCardData>;
  onOpenThread?: (id: number) => void;
  compact?: boolean;
  task?: PageTask | null;
  /** My agents, for «Отдать моему агенту» on a channel message. */
  agents?: string[];
  linear: boolean;
  /** My member id: my own messages sit on the right. */
  meId?: string;
  pos?: Position;
}) {
  const agent = m.author_kind === "agent";
  const own = m.author_kind === "member" && m.author_id === meId;
  const [issue, setIssue] = useState(false);
  const bubble = own ? "bg-primary/20" : "bg-muted";
  const hasActions = (onOpenThread && !compact) || linear;
  return (
    <div className={`group flex items-end gap-2 px-2 ${pos.first ? "pt-2" : "pt-0.5"} ${own ? "justify-end" : ""}`}>
      {own ? null : <div className="w-8 shrink-0">{pos.last ? <Avatar name={m.author} kind={m.author_kind} id={m.author_id} /> : null}</div>}
      <div className={`flex min-w-0 max-w-[75%] flex-col gap-1 ${own ? "items-end" : "items-start"}`}>
        <div className={`min-w-0 max-w-full px-3 py-1.5 ${bubble} ${bubbleShape(own, pos)}`}>
          {!own && pos.first ? (
            <div style={hueVar(`${m.author_kind}:${m.author_id}`)} className="mb-0.5 flex flex-wrap items-baseline gap-1.5">
              <span className={`text-sm font-semibold ${nameColor}`}>{m.author}</span>
              {agent ? <span className="rounded bg-primary/10 px-1 text-[10px] uppercase tracking-wide text-primary">агент</span> : null}
              {m.author_kind === "app" ? <span className="rounded bg-foreground/10 px-1 text-[10px] uppercase tracking-wide text-muted-foreground">интеграция</span> : null}
            </div>
          ) : null}
          {task ? (
            <div className="mb-0.5">
              <TaskChip task={task} />
            </div>
          ) : null}
          {issue ? <IssueDialog rpc={rpc} messageId={m.id} onClose={() => setIssue(false)} /> : null}
          {m.text ? <Markdown content={m.text} className="text-sm [overflow-wrap:anywhere] [&_pre]:max-w-full [&_pre]:overflow-x-auto [&_table]:block [&_table]:max-w-full [&_table]:overflow-x-auto" /> : null}
          {call ? <CallCard call={call} rpc={rpc} /> : null}
          {m.access ? <AccessActions a={m.access} rpc={rpc} messageId={m.id} /> : null}
          <div className="flex min-w-0 flex-col gap-1 empty:hidden">
            <LinkCards refs={m.refs} cards={cards} />
          </div>
          {m.files.length ? (
            <div className="mt-1 flex flex-wrap gap-2">
              {m.files.map((f) => (
                <FileChip key={f.id} f={f} rpc={rpc} />
              ))}
            </div>
          ) : null}
          {invocations.length ? (
            <div className="mt-1 flex flex-col gap-0.5">
              {invocations.map((i) => (
                <div key={i.id} className={`flex items-baseline gap-2 text-xs ${i.status === "failed" ? "text-destructive" : "text-muted-foreground"}`}>
                  <span>
                    <span className="font-medium">@{i.agent}</span> · {invocationText(i)}
                  </span>
                  {i.can_cancel ? <CancelButton id={i.id} rpc={rpc} /> : null}
                  {i.can_pr ? <PrButton id={i.id} rpc={rpc} /> : null}
                </div>
              ))}
            </div>
          ) : null}
          {onOpenThread && m.reply_count > 0 ? (
            <button type="button" onClick={() => onOpenThread(m.id)} className="mt-1 block text-xs font-medium text-primary hover:underline">
              {m.reply_count} {plural(m.reply_count, "ответ", "ответа", "ответов")}
              {m.last_reply_at ? <span className="font-normal text-muted-foreground"> · последний в {time(m.last_reply_at)}</span> : null}
            </button>
          ) : null}
          <div className="mt-0.5 flex items-baseline justify-end gap-3 text-[11px] leading-none text-muted-foreground">
            {hasActions ? (
              <span className="hidden items-baseline gap-3 group-hover:flex">
                {onOpenThread && !compact && m.root_id === null ? <AssignButton rpc={rpc} messageId={m.id} agents={agents} /> : null}
                {linear ? (
                  <button type="button" onClick={() => setIssue(true)} className="hover:text-foreground" title="Создать задачу Linear из этого сообщения (вашим ключом Linear)">
                    → Linear
                  </button>
                ) : null}
                {onOpenThread && !compact ? (
                  <button type="button" onClick={() => onOpenThread(m.id)} className="hover:text-foreground">
                    ответить в ветке
                  </button>
                ) : null}
              </span>
            ) : null}
            <span>{time(m.created_at)}</span>
          </div>
        </div>
      </div>
    </div>
  );
}

export function Feed({
  messages,
  invocations,
  cards,
  rpc,
  onOpenThread,
  tasks = [],
  calls = [],
  agents = [],
  linear,
  meId,
}: {
  calls?: PageCall[];
  tasks?: PageTask[];
  agents?: string[];
  linear: boolean;
  meId?: string;
  messages: PageMessage[];
  invocations: PageInvocation[];
  cards: Record<string, PageCardData>;
  rpc: Rpc;
  onOpenThread?: (id: number) => void;
}) {
  const end = useRef<HTMLDivElement>(null);
  const last = messages.at(-1)?.id ?? 0;
  useEffect(() => {
    end.current?.scrollIntoView({ block: "end" });
  }, [last]);
  const positions = seriesPositions(messages);
  return (
    <div className="flex flex-col py-2">
      {messages.length === 0 ? <div className="p-6 text-center text-sm text-muted-foreground">Пока пусто. Напишите первое сообщение.</div> : null}
      {messages.map((m, i) => {
        const pos = positions[i]!;
        return (
          <div key={m.id}>
            {pos.newDay ? (
              <div className="sticky top-1 z-[1] my-2 flex justify-center">
                <span className="rounded-full bg-muted px-3 py-0.5 text-xs text-muted-foreground">{dayLabel(m.created_at)}</span>
              </div>
            ) : null}
            <MessageView m={m} rpc={rpc} cards={cards} invocations={invocations.filter((i) => i.message_id === m.id)} onOpenThread={onOpenThread} task={tasks.find((t) => t.root_id === m.id)} call={calls.find((c) => c.root_id === m.id)} agents={agents} linear={linear} meId={meId} pos={pos} />
          </div>
        );
      })}
      <div ref={end} />
    </div>
  );
}
