import { expect, test } from "bun:test";
import { draftTitle, issueDraft, issueReply } from "./issue";
import type { Message } from "./protocol";

const msg = (text: string, over: Partial<Message> = {}): Message => ({ id: 42, channel_id: "ch", root_id: 40, author_kind: "member", author_id: "m", text, mentions: [], files: [], invocation_id: null, created_at: Date.UTC(2026, 11, 1, 17, 3), ...over });

test("title: the first meaningful line without markdown and mentions", () => {
  expect(draftTitle("\n## **Кнопка** оплаты не жмётся @kot-dev\nподробности", "general")).toBe("Кнопка оплаты не жмётся");
  expect(draftTitle("- [см. макет](https://x) тут", "general")).toBe("см. макет тут");
  expect(draftTitle("", "design")).toBe("Сообщение из #design");
  expect(draftTitle("а".repeat(300), "g")).toHaveLength(120);
});

test("description: the text, attachments and where it came from", () => {
  const d = issueDraft(msg("Падает оплата\nшаги: …", { files: [{ id: "f_1", sha256: "", name: "screen.png", mime: "image/png", size: 1, uploader_id: "m", created_at: 0 }] }), { channel: "general", author: "@vasya", at: () => "1 декабря 2026 г., 20:03" });
  expect(d.title).toBe("Падает оплата");
  expect(d.description).toContain("Падает оплата\nшаги: …");
  expect(d.description).toContain("Вложения в чате: screen.png");
  expect(d.description).toContain("Из командного чата bb: #general, сообщение 42 от @vasya, 1 декабря 2026 г., 20:03.");
  expect(d.description).toContain("ветка 40");
});

test("reply: a link, no title; only Linear URLs become links", () => {
  expect(issueReply("FE-7", "https://linear.app/kot/issue/FE-7/x")).toBe("Создал задачу Linear [FE-7](https://linear.app/kot/issue/FE-7/x)");
  expect(issueReply("FE-7", "javascript:alert(1)")).toBe("Создал задачу Linear FE-7");
  expect(issueReply("FE-7", "https://linear.app/a (b)")).not.toContain(" (b)");
});
