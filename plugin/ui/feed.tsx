// Messages: file chips, one message, the feed.
import { useEffect, useRef, useState } from "react";
import { Markdown } from "@get-bb/plugin-sdk/app";
import { isMarkdownFile } from "../lib/protocol";
import type { PageCardData, PageInvocation, PageMessage, PageTask } from "../server";
import { AssignButton, TaskChip } from "./tasks";
import { IssueDialog, LinkCards } from "./cards";
import { day, invocationText, plural, sizeText, time, type FileMeta, type Rpc } from "./common";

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
    <div className="w-full max-w-2xl rounded-md border border-border text-xs">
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
          {err ? <span className="text-destructive">{err}</span> : text === null ? <span className="text-muted-foreground">загружаю…</span> : <Markdown content={text} className="text-sm [overflow-wrap:anywhere]" />}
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

function Avatar({ name, kind }: { name: string; kind: PageMessage["author_kind"] }) {
  const letter = name.replace(/^@/, "").slice(0, 1).toUpperCase();
  const cls = kind === "agent" ? "bg-primary/15 text-primary" : kind === "app" ? "bg-violet-500/15 text-violet-700 dark:text-violet-300" : "bg-muted text-foreground";
  return (
    <div className={`flex size-8 shrink-0 items-center justify-center rounded-md text-sm font-semibold ${cls}`} aria-hidden>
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

export function MessageView({
  m,
  rpc,
  invocations,
  cards,
  onOpenThread,
  compact,
  task,
  agents = [],
  linear,
}: {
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
}) {
  const agent = m.author_kind === "agent";
  const [issue, setIssue] = useState(false);
  return (
    <div className="group flex gap-3 rounded-md px-2 py-1.5 hover:bg-muted/40">
      <Avatar name={m.author} kind={m.author_kind} />
      <div className="min-w-0 flex-1">
        <div className="flex items-baseline gap-2">
          <span className="text-sm font-semibold">{m.author}</span>
          {agent ? <span className="rounded bg-primary/10 px-1 text-[10px] uppercase tracking-wide text-primary">агент</span> : null}
          {m.author_kind === "app" ? <span className="rounded bg-violet-500/10 px-1 text-[10px] uppercase tracking-wide text-violet-700 dark:text-violet-300">интеграция</span> : null}
          <span className="text-xs text-muted-foreground">{time(m.created_at)}</span>
          {task ? <TaskChip task={task} /> : null}
          <span className="ml-auto hidden items-baseline gap-3 group-hover:flex">
            {onOpenThread && !compact && m.root_id === null ? <AssignButton rpc={rpc} messageId={m.id} agents={agents} /> : null}
            {linear ? (
              <button type="button" onClick={() => setIssue(true)} className="text-xs text-muted-foreground hover:text-foreground" title="Создать задачу Linear из этого сообщения (вашим ключом Linear)">
                → Linear
              </button>
            ) : null}
            {onOpenThread && !compact ? (
              <button type="button" onClick={() => onOpenThread(m.id)} className="text-xs text-muted-foreground hover:text-foreground">
                ответить в ветке
              </button>
            ) : null}
          </span>
        </div>
        {issue ? <IssueDialog rpc={rpc} messageId={m.id} onClose={() => setIssue(false)} /> : null}
        {m.text ? <Markdown content={m.text} className="text-sm [overflow-wrap:anywhere]" /> : null}
        <LinkCards refs={m.refs} cards={cards} />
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
              </div>
            ))}
          </div>
        ) : null}
        {onOpenThread && m.reply_count > 0 ? (
          <button type="button" onClick={() => onOpenThread(m.id)} className="mt-1 text-xs font-medium text-primary hover:underline">
            {m.reply_count} {plural(m.reply_count, "ответ", "ответа", "ответов")}
            {m.last_reply_at ? <span className="font-normal text-muted-foreground"> · последний в {time(m.last_reply_at)}</span> : null}
          </button>
        ) : null}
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
  agents = [],
  linear,
}: {
  tasks?: PageTask[];
  agents?: string[];
  linear: boolean;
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
  let prevDay = "";
  return (
    <div className="flex flex-col py-2">
      {messages.length === 0 ? <div className="p-6 text-center text-sm text-muted-foreground">Пока пусто. Напишите первое сообщение.</div> : null}
      {messages.map((m) => {
        const d = day(m.created_at);
        const sep = d !== prevDay;
        prevDay = d;
        return (
          <div key={m.id}>
            {sep ? (
              <div className="my-2 flex items-center gap-2 px-2 text-xs text-muted-foreground">
                <div className="h-px flex-1 bg-border" />
                {d}
                <div className="h-px flex-1 bg-border" />
              </div>
            ) : null}
            <MessageView m={m} rpc={rpc} cards={cards} invocations={invocations.filter((i) => i.message_id === m.id)} onOpenThread={onOpenThread} task={tasks.find((t) => t.root_id === m.id)} agents={agents} linear={linear} />
          </div>
        );
      })}
      <div ref={end} />
    </div>
  );
}

