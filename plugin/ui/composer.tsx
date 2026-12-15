// The composer: text with @ suggestions, attachments, send.
import { useMemo, useRef, useState } from "react";
import type { ChangeEvent, KeyboardEvent } from "react";
import { guessMime } from "../lib/protocol";
import { errText, MAX_FILE, sizeText, type Mentionable, type PendingFile, type Rpc } from "./common";

export function Composer({ rpc, channel, rootId, mentionables, disabled, placeholder }: { rpc: Rpc; channel: string; rootId: number | null; mentionables: Mentionable[]; disabled: boolean; placeholder: string }) {
  const [text, setText] = useState("");
  const [files, setFiles] = useState<PendingFile[]>([]);
  const [busy, setBusy] = useState(false);
  const [canRetry, setCanRetry] = useState(false); // the last send failed for a reason that may pass
  const [note, setNote] = useState<{ text: string; bad: boolean } | null>(null);
  const [menu, setMenu] = useState<{ query: string; start: number; index: number } | null>(null);
  const area = useRef<HTMLTextAreaElement>(null);
  const picker = useRef<HTMLInputElement>(null);

  const options = useMemo(() => (menu ? mentionables.filter((m) => m.handle.startsWith(menu.query.toLowerCase())).slice(0, 8) : []), [menu, mentionables]);

  const onChange = (e: ChangeEvent<HTMLTextAreaElement>) => {
    const v = e.target.value;
    setText(v);
    const caret = e.target.selectionStart ?? v.length;
    const m = v.slice(0, caret).match(/(^|\s)@([a-zA-Z0-9_.-]*)$/);
    setMenu(m ? { query: m[2]!, start: caret - m[2]!.length - 1, index: 0 } : null);
  };
  const pick = (handle: string) => {
    if (!menu) return;
    const caret = area.current?.selectionStart ?? text.length;
    const next = `${text.slice(0, menu.start)}@${handle} ${text.slice(caret)}`;
    setText(next);
    setMenu(null);
    requestAnimationFrame(() => {
      const pos = menu.start + handle.length + 2;
      area.current?.focus();
      area.current?.setSelectionRange(pos, pos);
    });
  };

  const addFiles = async (list: FileList | null) => {
    if (!list) return;
    const out: PendingFile[] = [];
    for (const f of Array.from(list)) {
      if (f.size > MAX_FILE) {
        setNote({ text: `${f.name}: больше 25 МБ`, bad: true });
        continue;
      }
      const buf = new Uint8Array(await f.arrayBuffer());
      let bin = "";
      for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
      out.push({ name: f.name, mime: guessMime(f.name, f.type), dataBase64: btoa(bin), size: f.size });
    }
    setFiles((prev) => [...prev, ...out].slice(0, 10));
  };

  /** `/linear [TEAM] [title]` in a thread: the thread's first message becomes a Linear issue. */
  const linearCommand = async (args: string) => {
    if (rootId === null) throw new Error("/linear работает в ветке (задача из её первого сообщения); в канале — кнопка «→ Linear» у сообщения");
    const draft = await rpc.call("issueDraft", { messageId: rootId });
    const [first, ...rest] = args.trim().split(/\s+/).filter(Boolean);
    const byKey = first ? draft.teams.find((t) => t.key.toLowerCase() === first.toLowerCase()) : undefined;
    const title = (byKey ? rest : [first, ...rest]).filter(Boolean).join(" ") || draft.title;
    const teamId = byKey?.id ?? draft.teamId;
    if (!teamId) throw new Error("нет команды Linear: /linear КЛЮЧ заголовок");
    const r = await rpc.call("createIssue", { messageId: rootId, teamId, title, description: draft.description });
    setText("");
    setNote({ text: `создана ${r.identifier}`, bad: false });
  };

  const sendLabel = busy ? "…" : canRetry ? "Повторить" : "Отправить";

  const send = async () => {
    if (busy || (!text.trim() && !files.length)) return;
    setBusy(true);
    setNote(null);
    setCanRetry(false);
    try {
      const cmd = text.trim().match(/^\/linear(?:\s+([\s\S]*))?$/);
      if (cmd && !files.length) {
        await linearCommand(cmd[1] ?? "");
        return;
      }
      const r = await rpc.call("post", { channel, text, rootId, files: files.map(({ name, mime, dataBase64 }) => ({ name, mime, dataBase64 })) });
      if (r.error) {
        // not sent, may pass: the text stays, the button offers a retry
        setNote({ text: r.error, bad: true });
        setCanRetry(!!r.retryable);
        return;
      }
      setText("");
      setFiles([]);
      const parts = [...(r.invoked.length ? [`вызваны: ${r.invoked.map((h) => `@${h}`).join(", ")}`] : []), ...r.skipped.map((s) => (s.code === "closed" ? `@${s.handle} закрыт хозяином: кнопка «Попросить доступ» в ленте` : `@${s.handle} не вызван: ${s.reason}`))];
      // a closed agent is not an error: the feed offers the way out (ask the owner)
      if (parts.length) setNote({ text: parts.join(" · "), bad: r.skipped.some((s) => s.code !== "closed") });
    } catch (e) {
      setNote({ text: errText(e), bad: true });
    } finally {
      setBusy(false);
      area.current?.focus();
    }
  };

  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (menu && options.length) {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        const d = e.key === "ArrowDown" ? 1 : -1;
        setMenu({ ...menu, index: (menu.index + d + options.length) % options.length });
        return;
      }
      if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        pick(options[menu.index]!.handle);
        return;
      }
      if (e.key === "Escape") {
        setMenu(null);
        return;
      }
    }
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void send();
    }
  };

  return (
    <div className="relative border-t border-border px-3 py-2">
      {menu && options.length ? (
        <div className="absolute bottom-full left-3 z-10 mb-1 w-72 overflow-hidden rounded-md border border-border bg-popover shadow-md">
          {options.map((o, i) => (
            <button
              key={o.handle}
              type="button"
              onMouseDown={(e) => (e.preventDefault(), pick(o.handle))}
              className={`flex w-full items-baseline gap-2 px-3 py-1.5 text-left text-sm ${i === menu.index ? "bg-muted" : ""}`}
            >
              <span className="shrink-0 whitespace-nowrap font-medium">@{o.handle}</span>
              <span className="truncate text-xs text-muted-foreground">{o.hint}</span>
            </button>
          ))}
        </div>
      ) : null}
      {files.length ? (
        <div className="mb-2 flex flex-wrap gap-2">
          {files.map((f, i) => (
            <span key={i} className="flex items-center gap-1 rounded-md border border-border px-2 py-0.5 text-xs">
              📎 {f.name} <span className="text-muted-foreground">{sizeText(f.size)}</span>
              <button type="button" aria-label="убрать" className="ml-1 text-muted-foreground hover:text-foreground" onClick={() => setFiles(files.filter((_, j) => j !== i))}>
                ×
              </button>
            </span>
          ))}
        </div>
      ) : null}
      <div
        className="flex items-end gap-2 rounded-3xl border border-border bg-background px-3 py-1 focus-within:ring-1 focus-within:ring-ring"
        onDragOver={(e) => e.dataTransfer.types.includes("Files") && e.preventDefault()}
        onDrop={(e) => {
          if (!e.dataTransfer.files.length) return;
          e.preventDefault();
          void addFiles(e.dataTransfer.files);
        }}
      >
        <button type="button" className="pb-1 text-muted-foreground hover:text-foreground" title="Прикрепить файлы" onClick={() => picker.current?.click()} disabled={disabled}>
          📎
        </button>
        <input ref={picker} type="file" multiple className="hidden" onChange={(e) => (void addFiles(e.target.files), (e.target.value = ""))} />
        <textarea
          ref={area}
          value={text}
          onChange={onChange}
          onKeyDown={onKey}
          onPaste={(e) => {
            if (e.clipboardData.files.length) {
              e.preventDefault();
              void addFiles(e.clipboardData.files);
            }
          }}
          rows={Math.min(8, Math.max(1, text.split("\n").length))}
          placeholder={placeholder}
          disabled={disabled}
          className="max-h-48 min-h-[1.75rem] flex-1 resize-none bg-transparent py-1 text-sm outline-none placeholder:text-muted-foreground"
        />
        <button
          type="button"
          className={canRetry ? "mb-0.5 rounded-full bg-primary px-3 py-1 text-xs text-primary-foreground hover:opacity-90 disabled:opacity-50" : "mb-0.5 flex size-7 shrink-0 items-center justify-center rounded-full bg-primary text-primary-foreground hover:opacity-90 disabled:opacity-40"}
          onClick={() => void send()}
          disabled={disabled || busy || (!text.trim() && !files.length)}
          aria-label={sendLabel}
          title={sendLabel}
        >
          {canRetry || busy ? (
            sendLabel
          ) : (
            <svg viewBox="0 0 24 24" className="size-4" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M12 19V5M5 12l7-7 7 7" />
            </svg>
          )}
        </button>
      </div>
      {note ? <div className={`mt-1 text-xs ${note.bad ? "text-destructive" : "text-muted-foreground"}`}>{note.text}</div> : null}
    </div>
  );
}

