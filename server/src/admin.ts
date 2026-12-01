// team-admin: manage members and channels directly in the database.
// Run next to the server (in the container: `docker compose exec team bun src/admin.ts ...`).
//
//   member add <name> [--admin] [--env]   new member; prints the token once (--env: TEAM_URL/TEAM_TOKEN dotenv)
//   member list
//   member revoke <name>                  token stops working at once, live sockets close within 2 s
//   member rotate <name> [--env]          new token, old one stops working
//   channel add <name> [topic]
//   channel list
//   agents [--open]                       agents and their owners (--open: only those open to the team)
//   agent close <handle>                  answer only the owner (and drop queued guest calls)
//   invocations [--open]                  recent calls, or the ones taken but not finished
//   invocation cancel <id> [reason]       close a stuck call; the owner's bb stops its turn
//   backup                                run the daily backup now
import { join } from "node:path";
import { runBackup } from "./backup";
import { Room, RoomError } from "./room";

const dataDir = process.env.TEAM_DATA_DIR ?? "./data";
const backupDir = process.env.TEAM_BACKUP_DIR ?? join(dataDir, "backups");
const publicUrl = process.env.TEAM_PUBLIC_URL ?? "http://127.0.0.1:8787";

const argv = process.argv.slice(2);
const flag = (f: string) => argv.includes(f);
const [area, cmd, ...rest] = argv.filter((a) => !a.startsWith("--"));
const pos = rest;
const date = (ms: number | null) => (ms ? new Date(ms).toISOString().slice(0, 16).replace("T", " ") : "-");

const room = new Room(join(dataDir, "team.sqlite"));
const printToken = (name: string, token: string) => {
  if (flag("--env")) console.log(`TEAM_URL=${publicUrl}\nTEAM_TOKEN=${token}`);
  else console.log(`member ${name}\nTEAM_URL=${publicUrl}\nTEAM_TOKEN=${token}\n(shown once; pass it to the person privately)`);
};

try {
  if (area === "member" && cmd === "add" && pos[0]) {
    const { member, token } = room.addMember(pos[0], { admin: flag("--admin") });
    printToken(member.name, token);
  } else if (area === "member" && cmd === "list") {
    for (const m of room.members()) console.log(`${m.name.padEnd(20)} ${m.revoked_at ? "revoked " + date(m.revoked_at) : "active"}${m.is_admin ? "  admin" : ""}  since ${date(m.created_at)}`);
  } else if (area === "member" && cmd === "revoke" && pos[0]) {
    room.revokeMember(pos[0]);
    console.log(`revoked ${pos[0]}`);
  } else if (area === "member" && cmd === "rotate" && pos[0]) {
    printToken(pos[0], room.rotateToken(pos[0]));
  } else if (area === "channel" && cmd === "add" && pos[0]) {
    console.log(`#${room.addChannel(pos[0], pos.slice(1).join(" ")).name}`);
  } else if (area === "channel" && cmd === "list") {
    for (const c of room.channels()) console.log(`#${c.name.padEnd(20)} agents: ${c.agent_ids.map((a) => "@" + (room.agent(a)?.handle ?? a)).join(" ") || "-"}`);
  } else if (area === "agents") {
    for (const a of room.agents().filter((x) => !flag("--open") || (x.policy === "all" && !x.removed_at))) console.log(`@${a.handle.padEnd(20)} owner ${room.member(a.owner_id)?.name ?? a.owner_id}  ${a.policy}${a.removed_at ? "  removed" : ""}  ${a.title}`);
  } else if (area === "agent" && cmd === "close" && pos[0]) {
    const a = room.agentByHandle(pos[0].replace(/^@/, ""));
    if (!a) throw new Error(`no agent ${pos[0]}`);
    room.updateAgent(room.member(a.owner_id)!, a.handle, { policy: "owner" });
    console.log(`@${a.handle}: answers only its owner now`);
  } else if (area === "invocations") {
    const list = flag("--open") ? room.recentInvocations(10_000).filter((i) => ["delivered", "running", "needs_owner"].includes(i.status)) : room.recentInvocations(50);
    for (const i of list)
      console.log(`${i.id}  ${i.status.padEnd(11)} ${date(i.updated_at)}  @${room.agent(i.agent_id)?.handle ?? "?"}  owner ${room.member(i.owner_id)?.name ?? "?"}  seat ${i.claimed_by ?? "-"}${i.error ? `  ${i.error}` : ""}`);
    if (!list.length) console.log("no calls");
  } else if (area === "invocation" && cmd === "cancel" && pos[0]) {
    const inv = room.closeInvocation(pos[0], pos.slice(1).join(" ") || "отменено администратором");
    console.log(`${inv.id} ${inv.status}${inv.error ? `: ${inv.error}` : ""}`);
  } else if (area === "backup") {
    const r = runBackup(room, dataDir, backupDir);
    console.log(`${r.db}\nfiles copied: ${r.filesCopied}, pruned: ${r.pruned.join(", ") || "-"}`);
  } else {
    console.log("usage: team-admin member add|list|revoke|rotate … | channel add|list … | agents [--open] | agent close <handle> | invocations [--open] | invocation cancel <id> | backup");
    process.exitCode = area ? 1 : 0;
  }
} catch (e) {
  console.error(`team-admin: ${e instanceof RoomError || e instanceof Error ? e.message : String(e)}`);
  process.exitCode = 1;
} finally {
  room.close();
}
