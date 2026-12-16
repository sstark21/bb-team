// Calls on the «Команда» page: the start button, the card under a call's message,
// the embedded call (the room's LiveKit page), and «после созвона» in the call's thread.
import { useRef, useState, useSyncExternalStore } from "react";
import { UrlLink } from "@get-bb/plugin-sdk/app";
import { proposedTasks } from "../lib/call-tasks";
import type { PageCall, PageMessage } from "../server";
import { btn, btnPrimary, errText, MAX_FILE, time, type Rpc } from "./common";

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
  return { busy, error, run, setError };
}

export function StartCallButton({ rpc, channel, disabled }: { rpc: Rpc; channel: string; disabled: boolean }) {
  const { busy, error, run } = useAction();
  return (
    <>
      <button type="button" className={btn} disabled={disabled || busy} title="Новая комната для созвона; сообщение о нём появится в канале" onClick={() => run(() => rpc.call("callStart", { channel }))}>
        📞 Созвон
      </button>
      {error ? <span className="text-xs text-destructive">{error}</span> : null}
    </>
  );
}

const duration = (ms: number) => {
  const min = Math.max(1, Math.round(ms / 60_000));
  return min < 60 ? `${min} мин` : `${Math.floor(min / 60)} ч ${min % 60} мин`;
};

export function CallCard({ call, rpc }: { call: PageCall; rpc: Rpc }) {
  const { busy, error, run } = useAction();
  if (call.ended_at !== null)
    return (
      <div className="mt-1 text-xs text-muted-foreground">
        Созвон завершён в {time(call.ended_at)} · {duration(call.ended_at - call.started_at)}
        {call.participants.length ? ` · были: ${call.participants.join(", ")}` : ""}
      </div>
    );
  return (
    <div className="mt-1 space-y-1">
      {call.provider === "jaas" ? (
        <div className="flex items-center gap-1.5 text-xs">
          <span className={`size-2 rounded-full ${call.active.length ? "bg-green-500" : "bg-muted-foreground/40"}`} />
          {call.active.length ? `в звонке: ${call.active.join(", ")}` : "в звонке никого"}
        </div>
      ) : null}
      <div className="flex flex-wrap items-center gap-2">
        {call.url ? (
          <UrlLink href={call.url} target="_blank" className={btnPrimary}>
            Войти
          </UrlLink>
        ) : (
          <button type="button" className={btnPrimary} disabled={busy} onClick={() => run(async () => openCall.set((await rpc.call("callJoin", { rootId: call.root_id })).url))}>
            Войти
          </button>
        )}
        <button type="button" className={btn} disabled={busy} title={call.provider === "jaas" ? "Закрывает звонок для всех: участники отключатся" : "Закрывает звонок в чате, участников meet.jit.si не отключает"} onClick={() => run(() => rpc.call("callEnd", { rootId: call.root_id }))}>
          Завершить
        </button>
      </div>
      {error ? <div className="text-xs text-destructive">{error}</div> : null}
    </div>
  );
}

// The open call lives outside the feed: switching channels or threads must not hang it up.
const openCall = {
  url: null as string | null,
  listeners: new Set<() => void>(),
  set(url: string | null) {
    this.url = url;
    for (const f of this.listeners) f();
  },
};
const subscribe = (f: () => void) => {
  openCall.listeners.add(f);
  return () => void openCall.listeners.delete(f);
};

/** Mount once per page: the window of the call this person is in, if any. */
export function CallWindow() {
  const url = useSyncExternalStore(subscribe, () => openCall.url);
  if (!url) return null;
  const onClose = () => openCall.set(null);
  return (
    <div className="fixed inset-4 z-50 flex flex-col overflow-hidden rounded-lg border border-border bg-background shadow-xl">
      <div className="flex items-center gap-3 border-b border-border px-3 py-2 text-xs">
        <span className="font-semibold">Созвон</span>
        <span className="text-muted-foreground">В приложении bb для Mac камера недоступна: для видео откройте в браузере.</span>
        {/* leaving here first: otherwise the same person is in the room twice */}
        <UrlLink href={url} target="_blank" className={`${btn} ml-auto`} onClick={onClose}>
          В браузере
        </UrlLink>
        <button type="button" className={btn} onClick={onClose}>
          Выйти
        </button>
      </div>
      <iframe src={url} title="Созвон" className="min-h-0 flex-1" allow="camera; microphone; display-capture; autoplay; clipboard-write; fullscreen" />
    </div>
  );
}

async function base64(f: File) {
  const buf = new Uint8Array(await f.arrayBuffer());
  let bin = "";
  for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
  return btoa(bin);
}

/** In the thread of a call: a recording → transcript in the thread; a checked list → tasks in the channel. */
export function AfterCall({ rpc, rootId, messages }: { rpc: Rpc; rootId: number; messages: PageMessage[] }) {
  const { busy, error, run, setError } = useAction();
  const picker = useRef<HTMLInputElement>(null);
  const [draft, setDraft] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const upload = (f: File | undefined) => {
    if (!f) return;
    if (f.size > MAX_FILE) return setError(`${f.name}: больше 25 МБ. Сохраните только звук (m4a, webm)`);
    setDone(null);
    run(async () => {
      await rpc.call("callTranscribe", { rootId, name: f.name, mime: f.type, dataBase64: await base64(f) });
      setDone("расшифровка в ветке");
    });
  };
  const titles = (draft ?? "").split("\n").map((l) => l.trim()).filter(Boolean);
  return (
    <div className="space-y-2 border-b border-border px-3 py-2">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-xs text-muted-foreground">после созвона</span>
        <button type="button" className={btn} disabled={busy} title="Запись расшифрует ваш bb (bb voice transcribe). Текст увидит вся команда, саму запись чат не хранит" onClick={() => picker.current?.click()}>
          {busy && draft === null ? "Расшифровываю…" : "Расшифровать запись"}
        </button>
        <input ref={picker} type="file" accept="audio/*,video/*,.m4a,.webm,.mp3,.wav,.ogg" className="hidden" onChange={(e) => (upload(e.target.files?.[0]), (e.target.value = ""))} />
        {draft === null ? (
          <button type="button" className={btn} disabled={busy} onClick={() => (setDone(null), setDraft(proposedTasks(messages.map((m) => m.text)).join("\n")))}>
            Задачи по итогам
          </button>
        ) : null}
      </div>
      {draft !== null ? (
        <div className="space-y-2">
          <textarea className="w-full rounded-md border border-border bg-background p-2 text-xs" rows={Math.min(10, Math.max(3, titles.length + 1))} value={draft} onChange={(e) => setDraft(e.target.value)} placeholder="Одна задача на строку. Список может предложить агент: попросите его ответить в ветке пунктами «- [ ] …»" />
          <div className="flex gap-2">
            <button
              type="button"
              className={btnPrimary}
              disabled={busy || !titles.length || titles.length > 20}
              onClick={() =>
                run(async () => {
                  const r = await rpc.call("callTasks", { rootId, titles });
                  setDraft(r.left.length ? r.left.join("\n") : null);
                  if (r.error) throw new Error(`создано ${r.created}, остальные не созданы: ${r.error}`);
                  setDone(`создано заданий: ${r.created}`);
                })
              }
            >
              Создать задания на меня
            </button>
            <button type="button" className={btn} disabled={busy} onClick={() => setDraft(null)}>
              Отмена
            </button>
          </div>
          {titles.length > 20 ? <div className="text-xs text-destructive">не больше 20 за раз</div> : null}
        </div>
      ) : null}
      {done ? <div className="text-xs text-muted-foreground">{done}</div> : null}
      {error ? <div className="text-xs text-destructive">{error}</div> : null}
    </div>
  );
}
