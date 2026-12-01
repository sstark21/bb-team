// Messages: file chips, one message, the feed.
import { useEffect, useRef, useState } from "react";
import { Markdown } from "@get-bb/plugin-sdk/app";
import type { PageInvocation, PageMessage } from "../server";
import { day, invocationText, plural, sizeText, time, type FileMeta, type Rpc } from "./common";

const fileCache = new Map<string, Promise<{ name: string; mime: string; dataBase64: string }>>();
function fetchFile(rpc: Rpc, id: string) {
  if (!fileCache.has(id)) fileCache.set(id, rpc.call("file", { id }).catch((e) => (fileCache.delete(id), Promise.reject(e))));
  return fileCache.get(id)!;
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

function Avatar({ name, agent }: { name: string; agent: boolean }) {
  const letter = name.replace(/^@/, "").slice(0, 1).toUpperCase();
  return (
    <div className={`flex size-8 shrink-0 items-center justify-center rounded-md text-sm font-semibold ${agent ? "bg-primary/15 text-primary" : "bg-muted text-foreground"}`} aria-hidden>
      {agent ? "✦" : letter}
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
  onOpenThread,
  compact,
}: {
  m: PageMessage;
  rpc: Rpc;
  invocations: PageInvocation[];
  onOpenThread?: (id: number) => void;
  compact?: boolean;
}) {
  const agent = m.author_kind === "agent";
  return (
    <div className="group flex gap-3 rounded-md px-2 py-1.5 hover:bg-muted/40">
      <Avatar name={m.author} agent={agent} />
      <div className="min-w-0 flex-1">
        <div className="flex items-baseline gap-2">
          <span className="text-sm font-semibold">{m.author}</span>
          {agent ? <span className="rounded bg-primary/10 px-1 text-[10px] uppercase tracking-wide text-primary">агент</span> : null}
          <span className="text-xs text-muted-foreground">{time(m.created_at)}</span>
          {onOpenThread && !compact ? (
            <button type="button" onClick={() => onOpenThread(m.id)} className="ml-auto hidden text-xs text-muted-foreground hover:text-foreground group-hover:block">
              ответить в ветке
            </button>
          ) : null}
        </div>
        {m.text ? <Markdown content={m.text} className="text-sm [overflow-wrap:anywhere]" /> : null}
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

export function Feed({ messages, invocations, rpc, onOpenThread }: { messages: PageMessage[]; invocations: PageInvocation[]; rpc: Rpc; onOpenThread?: (id: number) => void }) {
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
            <MessageView m={m} rpc={rpc} invocations={invocations.filter((i) => i.message_id === m.id)} onOpenThread={onOpenThread} />
          </div>
        );
      })}
      <div ref={end} />
    </div>
  );
}

