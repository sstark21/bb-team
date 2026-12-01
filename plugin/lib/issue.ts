// A chat message → a Linear issue draft (title, description with a reference
// back to the message) and the reply that links the issue in the chat thread.
// Creating the issue is a person's action from the page or `bb team issue`,
// never something an agent called from the channel does on its own.
import type { Message } from "./protocol";

const TITLE_MAX = 120;

/** Markdown and mentions stripped to a one-line title. */
export function draftTitle(text: string, channel: string): string {
  const line =
    text
      .split("\n")
      .map((l) =>
        l
          .replace(/^\s*(?:[#>*-]+|\d+\.)\s*/, "")
          .replace(/[*_`~]+/g, "")
          .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
          .replace(/(^|\s)@[\w.-]+/g, "$1")
          .replace(/\s+/g, " ")
          .trim(),
      )
      .find((l) => l.length > 0) ?? "";
  if (!line) return `Сообщение из #${channel}`;
  return line.length > TITLE_MAX ? `${line.slice(0, TITLE_MAX - 1)}…` : line;
}

export function draftDescription(m: Message, opts: { channel: string; author: string; at?: (ms: number) => string }): string {
  const at = opts.at ?? ((ms: number) => new Date(ms).toLocaleString("ru-RU", { day: "numeric", month: "long", year: "numeric", hour: "2-digit", minute: "2-digit" }));
  const root = m.root_id ?? m.id;
  const lines = [m.text.trim() || "(без текста)"];
  if (m.files.length) lines.push("", `Вложения в чате: ${m.files.map((f) => f.name).join(", ")}`);
  lines.push(
    "",
    "---",
    `Из командного чата bb: #${opts.channel}, сообщение ${m.id} от ${opts.author}, ${at(m.created_at)}.`,
    `Открыть: bb → «Команда» → #${opts.channel} → ветка ${root}.`,
  );
  return lines.join("\n");
}

export function issueDraft(m: Message, opts: { channel: string; author: string; at?: (ms: number) => string }) {
  return { title: draftTitle(m.text, opts.channel), description: draftDescription(m, opts) };
}

/** The reply in the message's thread. No title in it: only people with access see it (as a card). */
export function issueReply(identifier: string, url: string): string {
  const safeUrl = /^https:\/\/linear\.app\//.test(url) ? url.replace(/[()\s<>]/g, encodeURIComponent) : null;
  return safeUrl ? `Создал задачу Linear [${identifier}](${safeUrl})` : `Создал задачу Linear ${identifier}`;
}
