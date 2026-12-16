// The room protocol: one source of truth for the server and the plugin.
// The server imports only the types (erased at runtime); the plugin parses
// everything that comes over the wire with these schemas.
import { z } from "zod";

export const MAX_FILE_BYTES = 25 * 1024 * 1024;
export const MAX_TEXT = 20_000;
/** How deep agent → agent calls may chain (a person's @ is depth 1). */
export const MAX_CHAIN_DEPTH = 3;
/** Names nobody may take: they read like broadcast mentions. */
export const RESERVED_NAMES = ["all", "here", "channel", "everyone", "team"];
/**
 * Who may call a NEW agent. "owner": only its owner (colleagues must ask for access);
 * "all": anyone in the channel. The owner can change it per agent. The one place to change the default.
 */
export const DEFAULT_AGENT_POLICY: "all" | "owner" = "all";

export const memberSchema = z.object({ id: z.string(), name: z.string(), created_at: z.number(), revoked_at: z.number().nullable(), is_admin: z.number() });
export const memberRowSchema = z.object({ id: z.string(), name: z.string(), revoked: z.boolean(), online: z.boolean() });
export const agentSchema = z.object({
  id: z.string(),
  handle: z.string(),
  owner_id: z.string(),
  title: z.string(),
  policy: z.enum(["all", "owner"]),
  created_at: z.number(),
  removed_at: z.number().nullable(),
});
export const channelSchema = z.object({ id: z.string(), name: z.string(), topic: z.string(), created_at: z.number(), agent_ids: z.array(z.string()) });
export const fileMetaSchema = z.object({ id: z.string(), sha256: z.string(), name: z.string(), mime: z.string(), size: z.number(), uploader_id: z.string(), created_at: z.number() });
export const linearEventMetaSchema = z.object({
  event: z.enum(["status", "assignee", "comment"]),
  identifier: z.string(),
  url: z.string().nullable(),
  title: z.string().nullable(),
  team: z.string().nullable(),
});
/**
 * An access notice from the room itself (author app "team"):
 * - closed: a colleague called an agent that answers only its owner (the notice sits where they wrote);
 * - request: the colleague asked the owner to open the agent (a channel message that names the owner).
 */
export const accessMetaSchema = z.object({ agent: z.string(), state: z.enum(["closed", "request"]), requester_id: z.string() });
export const messageMetaSchema = z.object({ linear: linearEventMetaSchema.optional(), access: accessMetaSchema.optional() }).passthrough();
export const messageSchema = z.object({
  id: z.number(),
  channel_id: z.string(),
  root_id: z.number().nullable(),
  /** `app`: an integration (author_id names it, e.g. "linear"); its messages never call agents. */
  author_kind: z.enum(["member", "agent", "app"]),
  author_id: z.string(),
  text: z.string(),
  mentions: z.array(z.string()),
  files: z.array(fileMetaSchema),
  invocation_id: z.string().nullable(),
  final: z.number().optional(),
  /** Structured facts about an integration message (what it is about). */
  meta: messageMetaSchema.nullable().optional(),
  created_at: z.number(),
});
/** `needs_owner`: the bb thread waits for its owner's approval (a permission prompt or a question). */
export const invocationStatusSchema = z.enum(["queued", "delivered", "running", "needs_owner", "done", "failed"]);
export const FINAL_STATUSES = ["done", "failed"] as const;
export const invocationSchema = z.object({
  id: z.string(),
  agent_id: z.string(),
  owner_id: z.string(),
  channel_id: z.string(),
  root_id: z.number(),
  message_id: z.number(),
  requested_by_kind: z.enum(["member", "agent"]),
  requested_by_id: z.string(),
  depth: z.number(),
  status: invocationStatusSchema,
  error: z.string().nullable(),
  /** Which seat (one bb install) took the call; only that seat may close it as lost. */
  claimed_by: z.string().nullable().optional(),
  /** 1 for «give the thread to my agent»: the call gets the files of the whole thread. */
  assigned: z.number().nullable().optional(),
  created_at: z.number(),
  updated_at: z.number(),
});
/** A channel thread that became a task. Set by people; a running call of the assignee's agent moves it to in_progress. */
export const taskStatusSchema = z.enum(["taken", "in_progress", "done"]);
export const taskSchema = z.object({
  root_id: z.number(),
  channel_id: z.string(),
  status: taskStatusSchema,
  assignee_id: z.string(),
  /** The assignee's agent the thread was given to, if any. */
  agent_id: z.string().nullable(),
  updated_by: z.string(),
  created_at: z.number(),
  updated_at: z.number(),
});
/**
 * A call held by a root message of a channel. `url` is set for meet.jit.si rooms (`meet`).
 * `jaas` means an embedded call joined through the server (POST /api/calls/:id/join → the room's
 * call page): JaaS on server 0.7, our LiveKit since server 0.8. The name stays so plugins
 * 0.8–0.10, whose schema knows only these two, keep reading the room's state.
 * `active`: member ids in the call now, `participants`: everyone who was in it.
 */
export const callSchema = z.object({
  id: z.string(),
  channel_id: z.string(),
  root_id: z.number(),
  provider: z.enum(["meet", "jaas"]),
  url: z.string().nullable(),
  started_by: z.string(),
  started_at: z.number(),
  ended_at: z.number().nullable(),
  active: z.array(z.string()),
  participants: z.array(z.string()),
});
export type Call = z.infer<typeof callSchema>;
export const TASK_ACTIONS = ["take", "start", "done", "drop"] as const;
export type TaskAction = (typeof TASK_ACTIONS)[number];
/**
 * pluginVersion: the version of the plugin archive this server serves (GET /api/plugin.tar.gz),
 * the one members should run; null when the server has no archive, absent before server 0.6.1.
 */
export const serverInfoSchema = z.object({ version: z.string(), minPluginVersion: z.string(), instance: z.string().optional(), pluginVersion: z.string().nullable().optional() });

/**
 * Integrations the room admin configured (`team-admin linear …`, `team-admin share …`):
 * - linear_routes: which channel gets the events of a Linear team or project;
 * - shared: GitHub repos (owner/repo or owner/*) and Linear teams whose content the
 *   team shares; only those reach an agent in full when a colleague calls it.
 *   A Linear team or project with a route counts as shared.
 */
export const linearRouteSchema = z.object({ kind: z.enum(["team", "project"]), key: z.string(), channel_id: z.string() });
export const sharedSourceSchema = z.object({ kind: z.enum(["github", "linear"]), key: z.string() });
export const integrationsSchema = z.object({ linear_routes: z.array(linearRouteSchema), shared: z.array(sharedSourceSchema), linear_webhook: z.boolean() });
export const EMPTY_INTEGRATIONS: Integrations = { linear_routes: [], shared: [], linear_webhook: false };

export type Task = z.infer<typeof taskSchema>;
export type TaskStatus = z.infer<typeof taskStatusSchema>;
export type Member = z.infer<typeof memberSchema>;
export type MemberRow = z.infer<typeof memberRowSchema>;
export type Agent = z.infer<typeof agentSchema>;
export type Channel = z.infer<typeof channelSchema>;
export type FileMeta = z.infer<typeof fileMetaSchema>;
export type Message = z.infer<typeof messageSchema>;
export type InvocationStatus = z.infer<typeof invocationStatusSchema>;
export type Invocation = z.infer<typeof invocationSchema>;
export type ServerInfo = z.infer<typeof serverInfoSchema>;
export type MessageMeta = z.infer<typeof messageMetaSchema>;
export type LinearEventMeta = z.infer<typeof linearEventMetaSchema>;
export type LinearRoute = z.infer<typeof linearRouteSchema>;
export type SharedSource = z.infer<typeof sharedSourceSchema>;
export type Integrations = z.infer<typeof integrationsSchema>;
export type Author = { kind: "member" | "agent"; id: string };
/** `closed`: the agent is closed to the team by its owner (the caller may ask for access). */
export type Skip = { handle: string; reason: string; code?: "closed" };

/** Events in the room's log, one schema per type. Unknown types are skipped by clients. */
export const roomEventSchema = z.discriminatedUnion("type", [
  z.object({ id: z.number(), type: z.literal("message.created"), created_at: z.number(), payload: z.object({ message: messageSchema }) }),
  z.object({ id: z.number(), type: z.literal("invocation.updated"), created_at: z.number(), payload: z.object({ invocation: invocationSchema }) }),
  z.object({ id: z.number(), type: z.literal("agent.updated"), created_at: z.number(), payload: z.object({ agent: agentSchema }) }),
  z.object({ id: z.number(), type: z.literal("channel.updated"), created_at: z.number(), payload: z.object({ channel: channelSchema }) }),
  z.object({ id: z.number(), type: z.literal("member.updated"), created_at: z.number(), payload: z.object({ member: memberSchema }) }),
  z.object({ id: z.number(), type: z.literal("task.updated"), created_at: z.number(), payload: z.object({ root_id: z.number(), task: taskSchema.nullable() }) }),
  z.object({ id: z.number(), type: z.literal("call.updated"), created_at: z.number(), payload: z.object({ call: callSchema }) }),
  z.object({ id: z.number(), type: z.literal("integrations.updated"), created_at: z.number(), payload: z.object({ integrations: integrationsSchema }) }),
]);
export type RoomEvent = z.infer<typeof roomEventSchema>;
export type RoomEventType = RoomEvent["type"];
/** What the server stores and sends before a client parses it. */
export type RawRoomEvent = { id: number; type: string; payload: unknown; created_at: number };

export const roomStateSchema = z.object({
  me: memberSchema,
  server: serverInfoSchema,
  channels: z.array(channelSchema),
  members: z.array(memberRowSchema),
  agents: z.array(agentSchema),
  /** Missing on servers before 0.5. */
  integrations: integrationsSchema.optional(),
  /** Missing on servers before 0.6. */
  tasks: z.array(taskSchema).optional(),
  /** Missing on servers before 0.7. */
  calls: z.array(callSchema).optional(),
  last_event_id: z.number(),
});
export type RoomState = z.infer<typeof roomStateSchema>;
export const postResultSchema = z.object({
  message: messageSchema,
  invocations: z.array(invocationSchema),
  skipped: z.array(z.object({ handle: z.string(), reason: z.string(), code: z.enum(["closed"]).optional() })),
  duplicate: z.boolean().optional(),
});
export const accessRequestResultSchema = z.object({ message: messageSchema.nullable(), already_open: z.boolean(), duplicate: z.boolean() });
export type AccessRequestResult = z.infer<typeof accessRequestResultSchema>;
export type PostResult = z.infer<typeof postResultSchema>;
export type PostInput = { channel: string; text: string; root_id?: number | null; file_ids?: string[]; as_agent?: string | null; invocation_id?: string | null; final?: boolean };

/**
 * What a colleague gets from a guest call: said before (status line), in the agent's rules and
 * under every answer. A guest cannot run commands, commit, push or open a PR.
 */
export const GUEST_RESULT_NOTE = "Вызов коллеги: результат — патч (незакоммиченные правки в копии репозитория хозяина), а не коммит, PR или прогон тестов. Применить патч, запустить тесты и открыть PR может только хозяин.";
/** The answer of a guest call with the note under it; the answer is cut so the note always fits in a message. */
export function guestReply(text: string, guest: boolean): string {
  if (!guest) return text;
  const note = `\n\n_${GUEST_RESULT_NOTE}_`;
  return `${text.length + note.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT - note.length - 1)}…` : text}${note}`;
}
export const GUEST_STATUS_NOTE = "результат будет патчем, без коммита, PR и тестов";

// ------------------------------------------------------------------ file types

const EXT_MIME: Record<string, string> = {
  md: "text/markdown",
  markdown: "text/markdown",
  mdx: "text/markdown",
  txt: "text/plain",
  json: "application/json",
  csv: "text/csv",
  pdf: "application/pdf",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
};

/**
 * A browser often gives an empty type (or octet-stream) for files it does not know, .md among them.
 * Keep a real type; otherwise guess by extension.
 */
export function guessMime(name: string, type?: string | null): string {
  const t = (type ?? "").split(";")[0]!.trim().toLowerCase();
  if (t && t !== "application/octet-stream") return t;
  const ext = name.toLowerCase().match(/\.([a-z0-9]+)$/)?.[1];
  return (ext && EXT_MIME[ext]) || "application/octet-stream";
}

export const isMarkdownFile = (f: { name: string; mime: string }) => guessMime(f.name, f.mime) === "text/markdown";
