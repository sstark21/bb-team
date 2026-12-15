// Shared helpers of the «Команда» page.
import type { useRpc } from "@get-bb/plugin-sdk/app";
import { GUEST_STATUS_NOTE, MAX_FILE_BYTES } from "../lib/protocol";
import type { PageInvocation, PageMessage, rpcContract } from "../server";

export type Rpc = ReturnType<typeof useRpc<typeof rpcContract>>;
export type PendingFile = { name: string; mime: string; dataBase64: string; size: number };
export type FileMeta = PageMessage["files"][number];
export type Mentionable = { handle: string; hint: string };

export const MAX_FILE = MAX_FILE_BYTES;
export const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
export const time = (ms: number) => new Date(ms).toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" });
export const day = (ms: number) => new Date(ms).toLocaleDateString("ru-RU", { day: "numeric", month: "long" });
export const plural = (n: number, one: string, few: string, many: string) => {
  const m10 = n % 10;
  const m100 = n % 100;
  return m10 === 1 && m100 !== 11 ? one : m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14) ? few : many;
};
export const sizeText = (n: number) => (n > 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} МБ` : `${Math.max(1, Math.round(n / 1024))} КБ`);

export const btn = "rounded-md border border-border px-2 py-1 text-xs hover:bg-muted disabled:opacity-50";
export const btnPrimary = "rounded-md bg-foreground px-3 py-1 text-xs text-background hover:opacity-90 disabled:opacity-50";

export function invocationText(i: PageInvocation): string {
  const t = baseText(i);
  // a colleague's call runs as a guest: say upfront what comes out of it
  return i.guest && i.status !== "done" && i.status !== "failed" ? `${t} · ${GUEST_STATUS_NOTE}` : t;
}

function baseText(i: PageInvocation): string {
  switch (i.status) {
    case "queued":
      return i.owner_online ? "передаю в bb хозяина…" : `в очереди: получит, когда bb @${i.owner} будет онлайн`;
    case "delivered":
      return "bb хозяина принял вызов";
    case "needs_owner":
      return `ждёт подтверждения @${i.owner} в его bb`;
    case "running":
      return i.error ? `работает в bb хозяина · ${i.error}` : "работает в bb хозяина";
    case "done":
      return "ответил";
    case "failed":
      return `не получилось${i.error ? `: ${i.error.slice(0, 120)}` : ""}`;
  }
}
