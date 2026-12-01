// A second team member without bb, for end-to-end checks on one machine.
// Reads TEAM_URL/TEAM_TOKEN from the env file given with --env.
//
//   bun test/e2e/member.ts --env vasya.env post "<text>" [--file path]... [--root id]
//   bun test/e2e/member.ts --env vasya.env wait-reply --root <id> --agent <handle> [--after <msg id>] [--timeout 600]
//   bun test/e2e/member.ts --env vasya.env wait-message --text "<substring>" [--timeout 30]   (over WebSocket)
//   bun test/e2e/member.ts --env vasya.env invocation <id>
//   bun test/e2e/member.ts --env vasya.env thread <root id>
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { RoomClient, RoomConnection, type Message, type RoomEvent } from "../../plugin/lib/client";

const args = process.argv.slice(2);
const val = (n: string) => {
  const i = args.indexOf(n);
  return i >= 0 ? args[i + 1] : undefined;
};
const all = (n: string) => args.flatMap((a, i) => (a === n && args[i + 1] ? [args[i + 1]!] : []));
const envFile = val("--env");
if (!envFile) throw new Error("--env <file> is required");
const env = Object.fromEntries(
  readFileSync(envFile, "utf8")
    .split("\n")
    .map((l) => l.match(/^([A-Z_]+)=(.*)$/))
    .filter(Boolean)
    .map((m) => [m![1]!, m![2]!]),
);
const c = new RoomClient(env.TEAM_URL!, env.TEAM_TOKEN!);
const valued = new Set(["--env", "--file", "--root", "--agent", "--after", "--timeout", "--text"]);
const pos = args.filter((a, i) => !a.startsWith("--") && !(i > 0 && valued.has(args[i - 1]!)));
const [cmd, ...rest] = pos;
const timeout = Number(val("--timeout") ?? 600) * 1000;
const out = (v: unknown) => console.log(JSON.stringify(v, null, 1));

if (cmd === "post") {
  const ids: string[] = [];
  for (const f of all("--file")) {
    const bytes = new Uint8Array(readFileSync(f));
    const mime = f.endsWith(".png") ? "image/png" : f.endsWith(".txt") || f.endsWith(".md") ? "text/plain" : "application/octet-stream";
    ids.push((await c.upload(bytes, basename(f), mime)).file.id);
  }
  const r = await c.post({ channel: "general", text: rest.join(" "), root_id: val("--root") ? Number(val("--root")) : null, file_ids: ids });
  out({ message_id: r.message.id, root_id: r.message.root_id, files: r.message.files.map((f) => f.name), invocations: r.invocations.map((i) => ({ id: i.id, status: i.status })), skipped: r.skipped });
} else if (cmd === "wait-reply") {
  const root = Number(val("--root"));
  const after = Number(val("--after") ?? 0);
  const { agents } = await c.state();
  const agent = agents.find((a) => a.handle === val("--agent"));
  if (!agent) throw new Error("no such agent");
  const t0 = Date.now();
  for (;;) {
    const { messages, invocations } = await c.thread(root);
    const reply = messages.find((m: Message) => m.author_kind === "agent" && m.author_id === agent.id && m.id > after);
    if (reply) {
      out({ seconds: Math.round((Date.now() - t0) / 1000), reply: { id: reply.id, root_id: reply.root_id, invocation_id: reply.invocation_id, text: reply.text }, invocations: invocations.map((i) => ({ id: i.id, status: i.status, error: i.error })) });
      break;
    }
    if (Date.now() - t0 > timeout) {
      out({ timeout: true, invocations: invocations.map((i) => ({ id: i.id, status: i.status, error: i.error })) });
      process.exit(1);
    }
    await Bun.sleep(3000);
  }
} else if (cmd === "wait-message") {
  const needle = val("--text") ?? "";
  const t0 = Date.now();
  let cursor = (await c.state()).last_event_id;
  await new Promise<void>((resolve, reject) => {
    const conn = new RoomConnection(c.url, env.TEAM_TOKEN!, {
      cursor: () => cursor,
      onEvent: (e: RoomEvent) => {
        cursor = e.id;
        const m = (e.payload as { message?: Message }).message;
        if (e.type === "message.created" && m?.text.includes(needle)) {
          out({ ms: Date.now() - t0, message: { id: m.id, author_id: m.author_id, text: m.text } });
          conn.stop();
          resolve();
        }
      },
      onInvocations: () => {},
    }).start();
    setTimeout(() => (conn.stop(), reject(new Error("timeout"))), timeout);
  });
} else if (cmd === "invocation") {
  out((await c.invocations()).invocations.find((i) => i.id === rest[0]));
} else if (cmd === "thread") {
  const r = await c.thread(Number(rest[0]));
  out({ messages: r.messages.map((m) => ({ id: m.id, root_id: m.root_id, author: `${m.author_kind}:${m.author_id}`, text: m.text.slice(0, 300), files: m.files.map((f) => f.name) })), invocations: r.invocations.map((i) => ({ id: i.id, status: i.status })) });
} else {
  console.log("commands: post | wait-reply | wait-message | invocation | thread");
}
