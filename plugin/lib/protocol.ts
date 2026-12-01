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
export const messageSchema = z.object({
  id: z.number(),
  channel_id: z.string(),
  root_id: z.number().nullable(),
  author_kind: z.enum(["member", "agent"]),
  author_id: z.string(),
  text: z.string(),
  mentions: z.array(z.string()),
  files: z.array(fileMetaSchema),
  invocation_id: z.string().nullable(),
  final: z.number().optional(),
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
  created_at: z.number(),
  updated_at: z.number(),
});
export const serverInfoSchema = z.object({ version: z.string(), minPluginVersion: z.string(), instance: z.string().optional() });

export type Member = z.infer<typeof memberSchema>;
export type MemberRow = z.infer<typeof memberRowSchema>;
export type Agent = z.infer<typeof agentSchema>;
export type Channel = z.infer<typeof channelSchema>;
export type FileMeta = z.infer<typeof fileMetaSchema>;
export type Message = z.infer<typeof messageSchema>;
export type InvocationStatus = z.infer<typeof invocationStatusSchema>;
export type Invocation = z.infer<typeof invocationSchema>;
export type ServerInfo = z.infer<typeof serverInfoSchema>;
export type Author = { kind: "member" | "agent"; id: string };
export type Skip = { handle: string; reason: string };

/** Events in the room's log, one schema per type. Unknown types are skipped by clients. */
export const roomEventSchema = z.discriminatedUnion("type", [
  z.object({ id: z.number(), type: z.literal("message.created"), created_at: z.number(), payload: z.object({ message: messageSchema }) }),
  z.object({ id: z.number(), type: z.literal("invocation.updated"), created_at: z.number(), payload: z.object({ invocation: invocationSchema }) }),
  z.object({ id: z.number(), type: z.literal("agent.updated"), created_at: z.number(), payload: z.object({ agent: agentSchema }) }),
  z.object({ id: z.number(), type: z.literal("channel.updated"), created_at: z.number(), payload: z.object({ channel: channelSchema }) }),
  z.object({ id: z.number(), type: z.literal("member.updated"), created_at: z.number(), payload: z.object({ member: memberSchema }) }),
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
  last_event_id: z.number(),
});
export type RoomState = z.infer<typeof roomStateSchema>;
export const postResultSchema = z.object({
  message: messageSchema,
  invocations: z.array(invocationSchema),
  skipped: z.array(z.object({ handle: z.string(), reason: z.string() })),
  duplicate: z.boolean().optional(),
});
export type PostResult = z.infer<typeof postResultSchema>;
export type PostInput = { channel: string; text: string; root_id?: number | null; file_ids?: string[]; as_agent?: string | null; invocation_id?: string | null; final?: boolean };
