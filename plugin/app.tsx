// bb-plugin-team: the «Команда» page. Channels and people on the left, the
// channel feed with a composer in the middle, a thread on the right.
// Data comes from the plugin server (local mirror); the server publishes
// "changed" and the page refetches.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ChangeEvent, KeyboardEvent, ReactNode } from "react";
import { Markdown, definePluginApp, useBbNavigate, useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import type { PageInvocation, PageMessage, TeamState, rpcContract } from "./server";

type Rpc = ReturnType<typeof useRpc<typeof rpcContract>>;
type PendingFile = { name: string; mime: string; dataBase64: string; size: number };
type FileMeta = PageMessage["files"][number];

const MAX_FILE = 25 * 1024 * 1024;
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const time = (ms: number) => new Date(ms).toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" });
const day = (ms: number) => new Date(ms).toLocaleDateString("ru-RU", { day: "numeric", month: "long" });
const plural = (n: number, one: string, few: string, many: string) => {
  const m10 = n % 10;
  const m100 = n % 100;
  return m10 === 1 && m100 !== 11 ? one : m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14) ? few : many;
};
const sizeText = (n: number) => (n > 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} МБ` : `${Math.max(1, Math.round(n / 1024))} КБ`);

const btn = "rounded-md border border-border px-2 py-1 text-xs hover:bg-muted disabled:opacity-50";
const btnPrimary = "rounded-md bg-foreground px-3 py-1 text-xs text-background hover:opacity-90 disabled:opacity-50";

function invocationText(i: PageInvocation): string {
  switch (i.status) {
    case "queued":
      return i.owner_online ? "передаю в bb хозяина…" : `в очереди: получит, когда bb @${i.owner} будет онлайн`;
    case "delivered":
      return "bb хозяина принял вызов";
    case "running":
      return "работает в bb хозяина";
    case "done":
      return "ответил";
    case "failed":
      return `не получилось${i.error ? `: ${i.error.slice(0, 120)}` : ""}`;
  }
}

function useTeamState(channel: string) {
  const rpc = useRpc<typeof rpcContract>();
  const [data, setData] = useState<TeamState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(
    () =>
      rpc.call("state", { channel }).then(
        (d) => (setData(d), setError(null)),
        (e) => setError(errText(e)),
      ),
    [rpc, channel],
  );
  useEffect(() => {
    void load();
    const id = setInterval(load, 30_000);
    return () => clearInterval(id);
  }, [load]);
  useRealtime("changed", () => void load());
  return { data, error, load, rpc };
}

// ------------------------------------------------------------------ files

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

function MessageView({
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
              <div key={i.id} className={`text-xs ${i.status === "failed" ? "text-destructive" : "text-muted-foreground"}`}>
                <span className="font-medium">@{i.agent}</span> · {invocationText(i)}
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

function Feed({ messages, invocations, rpc, onOpenThread }: { messages: PageMessage[]; invocations: PageInvocation[]; rpc: Rpc; onOpenThread?: (id: number) => void }) {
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

// ------------------------------------------------------------------ composer

type Mentionable = { handle: string; hint: string };

function Composer({ rpc, channel, rootId, mentionables, disabled, placeholder }: { rpc: Rpc; channel: string; rootId: number | null; mentionables: Mentionable[]; disabled: boolean; placeholder: string }) {
  const [text, setText] = useState("");
  const [files, setFiles] = useState<PendingFile[]>([]);
  const [busy, setBusy] = useState(false);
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
      out.push({ name: f.name, mime: f.type || "application/octet-stream", dataBase64: btoa(bin), size: f.size });
    }
    setFiles((prev) => [...prev, ...out].slice(0, 10));
  };

  const send = async () => {
    if (busy || (!text.trim() && !files.length)) return;
    setBusy(true);
    setNote(null);
    try {
      const r = await rpc.call("post", { channel, text, rootId, files: files.map(({ name, mime, dataBase64 }) => ({ name, mime, dataBase64 })) });
      setText("");
      setFiles([]);
      const parts = [...(r.invoked.length ? [`вызваны: ${r.invoked.map((h) => `@${h}`).join(", ")}`] : []), ...r.skipped.map((s) => `@${s.handle} не вызван: ${s.reason}`)];
      if (parts.length) setNote({ text: parts.join(" · "), bad: r.skipped.length > 0 });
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
    <div className="relative border-t border-border p-3">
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
      <div className="flex items-end gap-2 rounded-lg border border-border bg-background px-2 py-1.5 focus-within:ring-1 focus-within:ring-ring">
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
        <button type="button" className={btnPrimary} onClick={() => void send()} disabled={disabled || busy || (!text.trim() && !files.length)}>
          {busy ? "…" : "Отправить"}
        </button>
      </div>
      {note ? <div className={`mt-1 text-xs ${note.bad ? "text-destructive" : "text-muted-foreground"}`}>{note.text}</div> : null}
    </div>
  );
}

// ------------------------------------------------------------------ thread panel

function ThreadPanel({ rpc, rootId, channel, mentionables, disabled, onClose, version }: { rpc: Rpc; rootId: number; channel: string; mentionables: Mentionable[]; disabled: boolean; onClose: () => void; version: number }) {
  const [data, setData] = useState<{ messages: PageMessage[]; invocations: PageInvocation[] } | null>(null);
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
      <div className="min-h-0 flex-1 overflow-y-auto px-1 py-2">
        {error ? <div className="p-3 text-xs text-destructive">{error}</div> : null}
        {root ? <MessageView m={root} rpc={rpc} invocations={data!.invocations.filter((i) => i.message_id === root.id)} compact /> : null}
        {replies.length ? (
          <div className="my-1 flex items-center gap-2 px-2 text-xs text-muted-foreground">
            {replies.length} {plural(replies.length, "ответ", "ответа", "ответов")}
            <div className="h-px flex-1 bg-border" />
          </div>
        ) : null}
        <Feed messages={replies} invocations={data?.invocations ?? []} rpc={rpc} />
      </div>
      <Composer rpc={rpc} channel={channel} rootId={rootId} mentionables={mentionables} disabled={disabled} placeholder="Ответить в ветке… (@ — упомянуть)" />
    </div>
  );
}

// ------------------------------------------------------------------ my agents

function AgentsPanel({ data, rpc, onClose }: { data: TeamState; rpc: Rpc; onClose: () => void }) {
  const [lists, setLists] = useState<{ projects: { id: string; name: string }[]; presets: { name: string; label: string }[] } | null>(null);
  const [msg, setMsg] = useState<{ text: string; bad: boolean } | null>(null);
  useEffect(() => {
    rpc.call("projects", {}).then(setLists, (e) => setMsg({ text: errText(e), bad: true }));
  }, [rpc]);
  const mine = data.agents.filter((a) => a.mine);
  const others = data.agents.filter((a) => !a.mine);
  const blank = { handle: "", title: "", projectId: "", preset: "", policy: "all" as "all" | "owner", channels: ["general"] };
  const [form, setForm] = useState(blank);
  const editing = mine.some((a) => a.handle === form.handle);
  const edit = (a: TeamState["agents"][number]) =>
    setForm({ handle: a.handle, title: a.title, projectId: a.local?.project_id ?? "", preset: a.local?.preset ?? "", policy: a.policy, channels: data.channels.filter((c) => c.agent_ids.includes(a.id)).map((c) => c.name) });
  const save = async () => {
    try {
      const r = await rpc.call("saveAgent", { handle: form.handle, title: form.title, projectId: form.projectId, preset: form.preset || null, policy: form.policy, channels: form.channels });
      setMsg({ text: r.message, bad: false });
      setForm(blank);
    } catch (e) {
      setMsg({ text: errText(e), bad: true });
    }
  };
  const remove = async (handle: string) => {
    try {
      setMsg({ text: (await rpc.call("removeAgent", { handle })).message, bad: false });
    } catch (e) {
      setMsg({ text: errText(e), bad: true });
    }
  };
  const project = (id?: string) => lists?.projects.find((p) => p.id === id)?.name ?? id ?? "-";
  const input = "w-full rounded-md border border-border bg-background px-2 py-1 text-sm";
  return (
    <div className="min-h-0 flex-1 overflow-y-auto p-4 md:p-5">
      <div className="mx-auto w-full max-w-3xl space-y-5">
        <div className="flex items-center justify-between">
          <h2 className="text-base font-semibold">Мои агенты</h2>
          <button type="button" className={btn} onClick={onClose}>
            К каналу
          </button>
        </div>
        <p className="text-xs text-muted-foreground">
          Агент запускается только в вашем bb и по вашей подписке. В канал его добавляете только вы. Вызов не от вас идёт в отдельной рабочей копии (worktree) с подтверждением действий; push, мерж и удаление — только после
          вашего «да» в «Решениях».
        </p>
        {mine.length ? (
          <div className="divide-y divide-border rounded-md border border-border">
            {mine.map((a) => (
              <div key={a.id} className="flex items-center gap-3 p-3 text-sm">
                <div className="min-w-0 flex-1">
                  <div className="font-medium">
                    @{a.handle} <span className="font-normal text-muted-foreground">{a.title}</span>
                  </div>
                  <div className="text-xs text-muted-foreground">
                    проект {project(a.local?.project_id)}
                    {a.local?.preset ? ` · пресет ${a.local.preset}` : ""} · {a.policy === "owner" ? "отвечает только мне" : "отвечает всем в канале"} ·{" "}
                    {data.channels.filter((c) => c.agent_ids.includes(a.id)).map((c) => `#${c.name}`).join(" ") || "ни в одном канале"}
                    {!a.local ? <span className="text-destructive"> · не настроен в этом bb</span> : null}
                  </div>
                </div>
                <button type="button" className={btn} onClick={() => edit(a)}>
                  Изменить
                </button>
                <button type="button" className={btn} onClick={() => void remove(a.handle)}>
                  Удалить
                </button>
              </div>
            ))}
          </div>
        ) : (
          <div className="text-sm text-muted-foreground">У вас пока нет агентов в команде.</div>
        )}
        <div className="space-y-3 rounded-md border border-border p-3">
          <div className="text-sm font-medium">{editing ? `Изменить @${form.handle}` : "Новый агент"}</div>
          <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
            <label className="space-y-1 text-xs">
              <span className="text-muted-foreground">Имя для @ (латиница, цифры, - _ .)</span>
              <input className={input} value={form.handle} disabled={editing} onChange={(e) => setForm({ ...form, handle: e.target.value.toLowerCase() })} placeholder="kot-dev" />
            </label>
            <label className="space-y-1 text-xs">
              <span className="text-muted-foreground">Описание для коллег</span>
              <input className={input} value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} placeholder="ревью и правки в репо сайта" />
            </label>
            <label className="space-y-1 text-xs">
              <span className="text-muted-foreground">Проект bb, где запускать</span>
              <select className={input} value={form.projectId} onChange={(e) => setForm({ ...form, projectId: e.target.value })}>
                <option value="">— выберите —</option>
                {lists?.projects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            </label>
            <label className="space-y-1 text-xs">
              <span className="text-muted-foreground">Пресет (провайдер, модель, разрешения)</span>
              <select className={input} value={form.preset} onChange={(e) => setForm({ ...form, preset: e.target.value })}>
                <option value="">по умолчанию проекта</option>
                {lists?.presets.map((p) => (
                  <option key={p.name} value={p.name}>
                    {p.label} ({p.name})
                  </option>
                ))}
              </select>
            </label>
            <label className="space-y-1 text-xs">
              <span className="text-muted-foreground">Кто может вызывать</span>
              <select className={input} value={form.policy} onChange={(e) => setForm({ ...form, policy: e.target.value as "all" | "owner" })}>
                <option value="all">все в канале</option>
                <option value="owner">только я</option>
              </select>
            </label>
            <div className="space-y-1 text-xs">
              <span className="text-muted-foreground">Каналы</span>
              <div className="flex flex-wrap gap-3 pt-1">
                {data.channels.map((c) => (
                  <label key={c.id} className="flex items-center gap-1 text-sm">
                    <input type="checkbox" checked={form.channels.includes(c.name)} onChange={(e) => setForm({ ...form, channels: e.target.checked ? [...form.channels, c.name] : form.channels.filter((x) => x !== c.name) })} />#
                    {c.name}
                  </label>
                ))}
              </div>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <button type="button" className={btnPrimary} disabled={!form.handle || !form.projectId} onClick={() => void save()}>
              Сохранить
            </button>
            {editing ? (
              <button type="button" className={btn} onClick={() => setForm(blank)}>
                Отмена
              </button>
            ) : null}
            {msg ? <span className={`text-xs ${msg.bad ? "text-destructive" : "text-muted-foreground"}`}>{msg.text}</span> : null}
          </div>
        </div>
        {others.length ? (
          <div className="space-y-1">
            <div className="text-sm font-medium">Агенты коллег</div>
            {others.map((a) => (
              <div key={a.id} className="text-xs text-muted-foreground">
                <span className="font-medium text-foreground">@{a.handle}</span> — хозяин @{a.owner}
                {a.title ? ` · ${a.title}` : ""}
              </div>
            ))}
          </div>
        ) : null}
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ page

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="space-y-0.5">
      <div className="px-2 pb-1 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">{title}</div>
      {children}
    </div>
  );
}

function NotConfigured({ data }: { data: TeamState }) {
  return (
    <div className="mx-auto max-w-2xl space-y-3 p-6 text-sm">
      <h2 className="text-base font-semibold">Подключите командный чат</h2>
      <p>{data.connection.error}</p>
      <ol className="list-decimal space-y-1 pl-5">
        <li>Получите у администратора адрес и личный токен (он выдаётся командой team-admin member add).</li>
        <li>
          Попросите агента в любом треде: «подключи командный чат», или выполните сами:
          <pre className="mt-1 overflow-x-auto rounded-md bg-muted p-2 text-xs">bb secret request TEAM_URL TEAM_TOKEN --purpose "Командный чат" --write-env ~/.bb/plugins/team/team.env{"\n"}bb plugin reload team</pre>
        </li>
      </ol>
    </div>
  );
}

function TeamPage({ subPath }: { subPath: string }) {
  const nav = useBbNavigate();
  const channel = decodeURIComponent(subPath.split("/")[0] || "general");
  const { data, error, rpc, load } = useTeamState(channel);
  const [threadId, setThreadId] = useState<number | null>(null);
  const [agentsOpen, setAgentsOpen] = useState(false);
  const [version, setVersion] = useState(0);
  useRealtime("changed", () => {
    setVersion((v) => v + 1);
  });

  const lastId = data?.messages.at(-1)?.id ?? 0;
  useEffect(() => {
    if (data?.channel && document.visibilityState === "visible") void rpc.call("markRead", { channel: data.channel });
  }, [rpc, data?.channel, lastId]);

  const mentionables = useMemo<Mentionable[]>(
    () => [
      ...(data?.members ?? []).filter((m) => !m.revoked && m.id !== data?.me?.id).map((m) => ({ handle: m.name, hint: m.online ? "в сети" : "человек" })),
      ...(data?.agents ?? [])
        .filter((a) => data?.channels.find((c) => c.name === data.channel)?.agent_ids.includes(a.id))
        .map((a) => ({ handle: a.handle, hint: `агент @${a.owner}${a.title ? ` · ${a.title}` : ""}` })),
    ],
    [data],
  );

  if (!data) return <div className="p-6 text-sm text-muted-foreground">{error ?? "Загружаю…"}</div>;
  if (!data.configured) return <NotConfigured data={data} />;
  const ch = data.channels.find((c) => c.name === data.channel);
  const conn = data.connection;
  const disabled = !data.me;

  return (
    <div className="flex h-full min-h-0">
      <aside className="flex w-56 shrink-0 flex-col gap-4 overflow-y-auto border-r border-border p-2 pt-3">
        <Section title="Каналы">
          {data.channels.map((c) => (
            <button
              key={c.id}
              type="button"
              onClick={() => (setAgentsOpen(false), setThreadId(null), nav.toPluginPanel("team", { subPath: c.name }))}
              className={`flex w-full items-center justify-between rounded-md px-2 py-1 text-sm ${c.name === data.channel && !agentsOpen ? "bg-muted font-medium" : "hover:bg-muted/60"}`}
            >
              <span># {c.name}</span>
              {c.unread ? <span className="rounded-full bg-primary px-1.5 text-[10px] text-primary-foreground">{c.unread}</span> : null}
            </button>
          ))}
        </Section>
        <Section title="Люди">
          {data.members
            .filter((m) => !m.revoked)
            .map((m) => (
              <div key={m.id} className="flex items-center gap-2 px-2 py-0.5 text-sm">
                <span className={`size-2 rounded-full ${m.online ? "bg-green-500" : "bg-muted-foreground/40"}`} title={m.online ? "в сети" : "не в сети"} />
                <span className={m.online ? "" : "text-muted-foreground"}>
                  {m.name}
                  {m.id === data.me?.id ? " (вы)" : ""}
                </span>
              </div>
            ))}
        </Section>
        <Section title="Агенты">
          {data.agents.map((a) => (
            <div key={a.id} className="px-2 py-0.5 text-sm" title={a.title}>
              <span className="text-primary">✦</span> {a.handle} <span className="text-xs text-muted-foreground">· {a.owner}</span>
            </div>
          ))}
          <button type="button" className="mt-1 w-full rounded-md px-2 py-1 text-left text-xs text-muted-foreground hover:bg-muted/60 hover:text-foreground" onClick={() => setAgentsOpen(true)}>
            ⚙ Мои агенты
          </button>
        </Section>
      </aside>

      {agentsOpen ? (
        <AgentsPanel data={data} rpc={rpc} onClose={() => setAgentsOpen(false)} />
      ) : (
        <main className="flex min-w-0 flex-1 flex-col">
          <div className="flex items-center gap-3 border-b border-border px-4 py-2">
            <div className="text-sm font-semibold"># {data.channel}</div>
            {ch?.topic ? <div className="truncate text-xs text-muted-foreground">{ch.topic}</div> : null}
            <div className="ml-auto flex items-center gap-2 text-xs text-muted-foreground">
              <span className={`size-2 rounded-full ${conn.state === "online" ? "bg-green-500" : conn.state === "connecting" ? "bg-yellow-500" : "bg-red-500"}`} />
              {conn.state === "online" ? `в сети как @${data.me?.name}` : conn.state === "connecting" ? "подключаюсь…" : `нет связи${conn.error ? `: ${conn.error}` : ""}`}
              {conn.state !== "online" ? (
                <button type="button" className={btn} onClick={() => void rpc.call("reconnect", {}).then(load)}>
                  Переподключить
                </button>
              ) : null}
            </div>
          </div>
          {data.upgradeNeeded ? <div className="bg-yellow-500/10 px-4 py-1 text-xs">Сервер ждёт более новую версию плагина: bb plugin update team</div> : null}
          <div className="min-h-0 flex-1 overflow-y-auto px-2">
            <Feed messages={data.messages} invocations={data.invocations} rpc={rpc} onOpenThread={setThreadId} />
          </div>
          <Composer rpc={rpc} channel={data.channel} rootId={null} mentionables={mentionables} disabled={disabled} placeholder={`Написать в #${data.channel}… (@ — упомянуть человека или агента)`} />
        </main>
      )}
      {threadId !== null && !agentsOpen ? (
        <ThreadPanel rpc={rpc} rootId={threadId} channel={data.channel} mentionables={mentionables} disabled={disabled} onClose={() => setThreadId(null)} version={version} />
      ) : null}
    </div>
  );
}

function useTeamBadge() {
  const { data } = useTeamState("general");
  const n = data?.channels.reduce((s, c) => s + c.unread, 0) ?? 0;
  if (!n) return null;
  return { text: String(n), tone: "neutral" as const, label: `Команда: непрочитанных ${n}` };
}

function TeamIcon({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.6A8 8 0 1 1 21 12Z" />
      <circle cx="9" cy="12" r="0.8" fill="currentColor" />
      <circle cx="12.5" cy="12" r="0.8" fill="currentColor" />
      <circle cx="16" cy="12" r="0.8" fill="currentColor" />
    </svg>
  );
}

export default definePluginApp((app) => {
  app.experimental_icons.register({ name: "team/team", component: TeamIcon });
  app.slots.navPanel({ id: "team", title: "Команда", icon: "team/team", path: "team", component: TeamPage, experimental_useBadge: useTeamBadge });
});
