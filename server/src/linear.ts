// Linear webhooks: signature check and payload → a short channel message.
//
// Linear signs the raw body with HMAC-SHA256 (hex) in `Linear-Signature`;
// `webhookTimestamp` (ms) must be within a minute of now. Only three kinds of
// change reach the channel: an issue's status, its assignee, and a new comment.
// Everything else is acknowledged and dropped.
import { createHmac, timingSafeEqual } from "node:crypto";
import type { LinearEventMeta } from "../../plugin/lib/protocol";

/** A delivery older or newer than this is refused (replay protection). */
export const MAX_SKEW_MS = 60_000;
export const MAX_WEBHOOK_BYTES = 1024 * 1024;

export function linearSignatureOk(rawBody: string | Uint8Array, header: string | null, secret: string): boolean {
  if (!header || !/^[0-9a-f]{64}$/i.test(header.trim())) return false;
  const want = createHmac("sha256", secret).update(rawBody).digest();
  const got = Buffer.from(header.trim(), "hex");
  return got.length === want.length && timingSafeEqual(got, want);
}

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : null);
const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);

/** FE-123 out of https://linear.app/<workspace>/issue/FE-123/slug#comment-… */
export function identifierFromUrl(url: string | null): string | null {
  const m = url?.match(/linear\.app\/(?:[^/]+\/)?issue\/([A-Z][A-Z0-9]{0,9}-\d{1,7})\b/);
  return m ? m[1]! : null;
}
/** The issue URL without the comment anchor. */
const issueUrl = (url: string | null) => url?.replace(/#.*$/, "") ?? null;

export type LinearChange = {
  meta: LinearEventMeta;
  /** For routing: the Linear team key and the project (id and name, when the payload has them). */
  teamKey: string | null;
  projectId: string | null;
  projectName: string | null;
  text: string;
};

/** Text from Linear goes into a chat message: one line, no markdown tricks, bounded. */
export function plain(s: string, max: number): string {
  const t = s
    .replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}
/** Escape characters that would turn Linear text into markdown structure or a mention. */
export const mdText = (s: string) => s.replace(/([\\`*_[\]<>#|~])/g, "\\$1").replace(/@/g, "@\u200b");

function link(meta: LinearEventMeta) {
  const label = `**${meta.identifier}**`;
  const head = meta.url && /^https:\/\/linear\.app\//.test(meta.url) ? `[${label}](${meta.url.replace(/[()\s<>]/g, encodeURIComponent)})` : label;
  return meta.title ? `${head} ${mdText(plain(meta.title, 140))}` : head;
}

/**
 * The change this delivery describes, or null when it is not one the channel
 * shows (another entity, a create/remove, an edit of other fields).
 */
export function linearChange(payload: unknown): LinearChange | null {
  const p = obj(payload);
  if (!p) return null;
  const type = str(p.type);
  const action = str(p.action);
  const data = obj(p.data);
  if (!data) return null;
  const actor = plain(str(obj(p.actor)?.name) ?? "кто-то", 60);
  const url = str(p.url);

  if (type === "Issue" && action === "update") {
    const from = obj(p.updatedFrom) ?? {};
    const statusChanged = "stateId" in from;
    const assigneeChanged = "assigneeId" in from;
    if (!statusChanged && !assigneeChanged) return null;
    const identifier = str(data.identifier) ?? identifierFromUrl(url);
    if (!identifier) return null;
    const team = obj(data.team);
    const project = obj(data.project);
    const meta: LinearEventMeta = {
      event: statusChanged ? "status" : "assignee",
      identifier,
      url: issueUrl(str(data.url) ?? url),
      title: str(data.title),
      team: str(team?.key) ?? identifier.split("-")[0]!,
    };
    const parts: string[] = [];
    if (statusChanged) parts.push(`статус → **${mdText(plain(str(obj(data.state)?.name) ?? "?", 40))}**`);
    if (assigneeChanged) {
      const who = str(obj(data.assignee)?.name) ?? str(obj(data.assignee)?.displayName);
      parts.push(who ? `назначена на **${mdText(plain(who, 60))}**` : "назначение снято");
    }
    return {
      meta,
      teamKey: meta.team,
      projectId: str(data.projectId) ?? str(project?.id),
      projectName: str(project?.name),
      text: `${link(meta)}: ${parts.join(", ")} · ${mdText(actor)}`,
    };
  }

  if (type === "Comment" && action === "create") {
    const issue = obj(data.issue);
    const identifier = str(issue?.identifier) ?? identifierFromUrl(url);
    if (!identifier) return null;
    const body = str(data.body);
    if (!body) return null;
    const author = plain(str(obj(data.user)?.name) ?? actor, 60);
    const meta: LinearEventMeta = {
      event: "comment",
      identifier,
      url: url && /^https:\/\/linear\.app\//.test(url) ? url : issueUrl(str(issue?.url)),
      title: str(issue?.title),
      team: str(obj(issue?.team)?.key) ?? identifier.split("-")[0]!,
    };
    return {
      meta,
      teamKey: meta.team,
      projectId: str(issue?.projectId) ?? str(obj(issue?.project)?.id),
      projectName: str(obj(issue?.project)?.name),
      text: `${link(meta)}: комментарий от ${mdText(author)}\n> ${mdText(plain(body, 400))}`,
    };
  }
  return null;
}
