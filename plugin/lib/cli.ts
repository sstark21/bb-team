// `bb team …` for people and agents. Publishing as the owner (`post`) is
// refused inside threads the team plugin started and their sub-threads: an
// agent answers only through its call (final answer, team_post), never as the
// person who owns it.
import { cliCommand, defineCli, PluginCliError, type PluginCliRegistration } from "@get-bb/plugin-sdk";
import type { ConnectionStatus, Member, Message, PostResult, ServerInfo } from "./client";
import { TASK_ACTIONS, type TaskAction } from "./protocol";
import type { RunRow } from "./runs";
import type { UpdateView } from "./update";

export type CliDeps = {
  envFile: string;
  pluginVersion: string;
  configured: () => { url: string } | null;
  connection: () => ConnectionStatus;
  me: () => Member | null;
  server: () => ServerInfo | null;
  channels: () => { name: string; unread: number }[];
  online: () => string[];
  agentsText: () => string;
  recentRuns: () => RunRow[];
  read: (channel: string, limit: number, root: number | null) => Message[];
  author: (m: Message) => string;
  agentHandle: (agentId: string) => string;
  post: (channel: string, text: string, root: number | null) => Promise<PostResult>;
  /** True when the thread (or one of its ancestors) was started by the team plugin. */
  insideTeamThread: (threadId: string) => Promise<boolean>;
  /** True when the directory is (inside) the workspace of a thread started by the team plugin. */
  insideTeamWorkspace: (cwd: string) => Promise<boolean>;
  reconnect: () => Promise<void>;
  /** The owner gives up on a call of their own agent (a stuck branch). */
  cancel: (invocationId: string) => Promise<{ id: string; status: string; error: string | null }>;
  /** GitHub and Linear: whose credentials, what the room routes and shares. */
  integrationsText: () => Promise<string>;
  /** "[в работе] @kot" for the root message of a task, else null. */
  taskText: (messageId: number) => string | null;
  setTask: (messageId: number, action: TaskAction) => Promise<{ status: string } | null>;
  /** «Отдать моему агенту»: the whole thread to the person's own agent. */
  assign: (messageId: number, handle: string) => Promise<{ message: { id: number } }>;
  /** A person turns a chat message into a Linear issue (their own Linear key). */
  createIssue: (messageId: number, team: string | null, title: string | null) => Promise<{ identifier: string; url: string; replyId: number | null }>;
  /** Self-update to the version the room serves. */
  update: { view: () => UpdateView; check: () => Promise<UpdateView>; apply: () => Promise<string>; setAuto: (on: boolean) => Promise<void> };
};

const SOURCE_TEXT = { archive: "server archive (updates itself)", git: "git (bb plugin update, not past the server's version)", dev: "dev checkout (git pull)", other: "other source" } as const;
export function updateText(v: UpdateView): string {
  return [
    `plugin ${v.installed}   room serves ${v.recommended ?? "-"}   source: ${SOURCE_TEXT[v.source]}`,
    `state: ${v.state}${v.target && v.state !== "current" ? ` → ${v.target}` : ""}${v.queued ? " (waits until the plugin is free)" : ""}`,
    `automatic updates: ${v.auto ? "on" : "off"}`,
    ...(v.note ? [`note: ${v.note}`] : []),
    ...(v.result ? [`last: ${v.result.ok ? "ok" : "failed"} ${time(v.result.at)} ${v.result.text}`] : []),
  ].join("\n");
}

/** Agents a chat call started never act as the person: no posts, no issues. */
async function refuseInTeamThread(d: CliDeps, ctx: { threadId?: string | null; cwd?: string | null }, what: string, hint: string) {
  // BB_THREAD_ID can be unset by the caller; the working directory of a team thread is checked too.
  if ((ctx.threadId && (await d.insideTeamThread(ctx.threadId))) || (ctx.cwd && (await d.insideTeamWorkspace(ctx.cwd))))
    throw new PluginCliError(`${what} is disabled in threads started by the team chat`, { code: "forbidden", hint });
}

const ok = (s: string) => ({ exitCode: 0, stdout: s.endsWith("\n") ? s : `${s}\n` });
const time = (ms: number) => new Date(ms).toLocaleString("ru-RU", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
const oneLine = (s: string, n: number) => {
  const t = s.replace(/\s+/g, " ");
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

export function teamCli(d: CliDeps): PluginCliRegistration {
  return defineCli({
    name: "team",
    summary: "Team chat (room server): status, read and post messages, agents",
    commands: {
      status: cliCommand({
        summary: "Connection, me, channels, recent calls of my agents",
        run: async () => {
          const cfg = d.configured();
          const c = d.connection();
          const lines = [
            `config: ${d.envFile}`,
            `  TEAM_URL   ${cfg?.url ?? "MISSING"}`,
            `  TEAM_TOKEN ${cfg ? "set" : "MISSING"}`,
            `connection: ${c.state}${c.error ? ` (${c.error})` : ""}`,
            `me: ${d.me() ? `@${d.me()!.name}` : "-"}   server ${d.server()?.version ?? "-"}   plugin ${d.pluginVersion}`,
            `channels: ${d.channels().map((x) => `#${x.name}`).join(" ") || "-"}   unread: ${d.channels().reduce((s, x) => s + x.unread, 0)}`,
            `online: ${d.online().map((n) => `@${n}`).join(" ") || "-"}`,
          ];
          try {
            lines.push(await d.integrationsText());
          } catch (e) {
            lines.push(`integrations: ${e instanceof Error ? e.message : String(e)}`);
          }
          const u = d.update.view();
          if (u.state === "available" || u.state === "dev" || u.state === "updating") lines.push(`update: ${u.state} → ${u.target} (bb team update)`);
          const runs = d.recentRuns();
          if (runs.length) lines.push("recent calls of my agents:", ...runs.map((r) => `  ${r.invocation_id} ${r.status.padEnd(8)} ${time(r.created_at)} thread ${r.thread_id ?? "-"}`));
          return ok(lines.join("\n"));
        },
      }),
      post: cliCommand({
        summary: "Post a message as yourself (people only; refused inside team threads)",
        options: {
          channel: { type: "string", description: "Channel", default: "general" },
          root: { type: "integer", description: "Reply in the thread of this message id", min: 1, max: Number.MAX_SAFE_INTEGER },
        },
        positionals: [{ name: "text", description: "Message text", required: true, variadic: true }],
        run: async ({ options, positionals }, ctx) => {
          await refuseInTeamThread(
            d,
            ctx,
            "bb team post",
            "Your final answer goes to the channel thread automatically; use the team_post tool for a short note. People post from the «Команда» page.",
          );
          const text = positionals.text.join(" ").trim();
          if (!text) throw new PluginCliError('usage: bb team post "<text>"');
          const r = await d.post(options.channel, text, options.root ?? null);
          const extra = [...r.invocations.map((i) => `called @${d.agentHandle(i.agent_id)}`), ...r.skipped.map((s) => `@${s.handle} not called: ${s.reason}`)];
          return ok(`message ${r.message.id}${extra.length ? `\n${extra.join("\n")}` : ""}`);
        },
      }),
      read: cliCommand({
        summary: "Recent messages of a channel or one thread (local mirror)",
        options: {
          channel: { type: "string", description: "Channel", default: "general" },
          n: { type: "integer", description: "How many root messages", min: 1, max: 200, default: 20, short: "n" },
          root: { type: "integer", description: "Show this thread", min: 1, max: Number.MAX_SAFE_INTEGER },
        },
        run: ({ options }) => {
          const rows = d.read(options.channel, options.n, options.root ?? null);
          return ok(
            rows.map((m) => `${m.id}${m.root_id ? ` ↳${m.root_id}` : ""}  ${time(m.created_at)}  ${d.author(m)}: ${m.root_id ? "" : `${d.taskText(m.id) ?? ""} `.trimStart()}${oneLine(m.text, 200)}${m.files.length ? `  [${m.files.map((f) => f.name).join(", ")}]` : ""}`).join("\n") ||
              "no messages",
          );
        },
      }),
      task: cliCommand({
        summary: "Status of a thread as a task: take, start, done or drop (people only; refused inside team threads)",
        positionals: [
          { name: "message", description: "Message id of the thread (bb team read shows ids)", required: true },
          { name: "action", description: TASK_ACTIONS.join(" | "), required: true },
        ],
        run: async ({ positionals }, ctx) => {
          await refuseInTeamThread(d, ctx, "bb team task", "Task statuses are set by people.");
          const id = Number(positionals.message);
          const action = positionals.action as TaskAction;
          if (!Number.isInteger(id) || id < 1 || !TASK_ACTIONS.includes(action)) throw new PluginCliError(`usage: bb team task <message id> ${TASK_ACTIONS.join("|")}`);
          const t = await d.setTask(id, action);
          return ok(t ? `task ${t.status}` : "not a task any more");
        },
      }),
      assign: cliCommand({
        summary: "Give a whole thread with its files to your own agent (people only; refused inside team threads)",
        positionals: [
          { name: "message", description: "Message id of the thread", required: true },
          { name: "agent", description: "Your agent's @name", required: true },
        ],
        run: async ({ positionals }, ctx) => {
          await refuseInTeamThread(d, ctx, "bb team assign", "Giving a thread to an agent is the person's action.");
          const id = Number(positionals.message);
          if (!Number.isInteger(id) || id < 1) throw new PluginCliError("usage: bb team assign <message id> <agent>");
          const r = await d.assign(id, positionals.agent.replace(/^@/, ""));
          return ok(`given: message ${r.message.id}`);
        },
      }),
      cancel: cliCommand({
        summary: "Cancel a call of your own agent (unblocks its branch); the room admin uses team-admin invocation cancel",
        positionals: [{ name: "invocation", description: "Call id (inv_…), see bb team status", required: true }],
        run: async ({ positionals }) => {
          const inv = await d.cancel(positionals.invocation);
          return ok(`${inv.id} ${inv.status}${inv.error ? `: ${inv.error}` : ""}`);
        },
      }),
      agents: cliCommand({ summary: "All agents and owners; mine with project", run: () => ok(d.agentsText() || "no agents") }),
      issue: cliCommand({
        summary: "Turn a chat message into a Linear issue with your Linear key (people only; refused inside team threads)",
        options: {
          team: { type: "string", description: "Linear team key (default: the channel's Linear team, else the last one used)" },
          title: { type: "string", description: "Issue title (default: the message's first line)" },
        },
        positionals: [{ name: "message", description: "Message id (bb team read shows ids)", required: true }],
        run: async ({ options, positionals }, ctx) => {
          await refuseInTeamThread(d, ctx, "bb team issue", "Creating a Linear issue from the chat is the person's action: they use the «→ Linear» button on the message or ask in their own thread.");
          const id = Number(positionals.message);
          if (!Number.isInteger(id) || id < 1) throw new PluginCliError("usage: bb team issue <message id> [--team KEY] [--title …]");
          const r = await d.createIssue(id, options.team ?? null, options.title ?? null);
          return ok(`${r.identifier} ${r.url}${r.replyId ? `\nlinked in the chat thread (message ${r.replyId})` : "\nthe chat reply was not posted"}`);
        },
      }),
      update: cliCommand({
        summary: "Plugin version vs the one the room serves; --now updates, --auto on|off",
        options: {
          check: { type: "boolean", description: "Check now (a git install asks its repository)" },
          now: { type: "boolean", description: "Update now (waits for a post or an agent call in progress)" },
          auto: { type: "string", description: "Automatic updates: on | off" },
        },
        run: async ({ options }, ctx) => {
          if (options.now || options.auto) await refuseInTeamThread(d, ctx, "bb team update", "Updating the plugin is the person's action.");
          const out: string[] = [];
          if (options.auto !== undefined) {
            if (options.auto !== "on" && options.auto !== "off") throw new PluginCliError("usage: bb team update --auto on|off");
            await d.update.setAuto(options.auto === "on");
          }
          if (options.check) await d.update.check();
          if (options.now) out.push(await d.update.apply());
          out.push(updateText(d.update.view()));
          return ok(out.join("\n"));
        },
      }),
      reconnect: cliCommand({
        summary: "Reload team.env and reconnect",
        run: async () => {
          await d.reconnect();
          return ok("reconnecting");
        },
      }),
    },
  });
}
