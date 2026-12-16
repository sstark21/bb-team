// team-room server entry. Env:
//   TEAM_DATA_DIR    database and files (default ./data)
//   TEAM_BACKUP_DIR  daily backups (default $TEAM_DATA_DIR/backups)
//   TEAM_BACKUP_HOUR UTC hour after which the daily backup runs (default 1)
//   PORT             listen port (default 8787)
//   TEAM_GUEST_CALLS  "on" lets members call agents their owners opened; anything else: only owners
//   LINEAR_WEBHOOK_SECRET  signing secret of the Linear webhook; without it POST /api/hooks/linear is 404
//   LIVEKIT_URL, LIVEKIT_API_KEY, LIVEKIT_API_SECRET  calls on our LiveKit server (LIVEKIT_API_URL: where this
//                    server reaches its API, default the same host over https); without them a call is a meet.jit.si link
//   LIVEKIT_NODE_IP  public IP LiveKit announces for media (read by the livekit service; here only to warn when it is missing)
//   TEAM_CALL_FRAME_ANCESTORS  more origins that may show the call page in a frame (a bb app on a remote bb server)
//   TEAM_ALLOW_NEW_DB "1": start an empty room even though the backup dir holds copies of one
import { join } from "node:path";
import { mkdirSync } from "node:fs";
import { backupDue, runBackup } from "./backup";
import { requireDatabase } from "./guard";
import { frameAncestorsFromEnv } from "./call-page";
import { livekitFromEnv, type LivekitConfig } from "./calls";
import { startServer } from "./http";
import { Room } from "./room";

const dataDir = process.env.TEAM_DATA_DIR ?? "./data";
const backupDir = process.env.TEAM_BACKUP_DIR ?? join(dataDir, "backups");
const backupHour = Number(process.env.TEAM_BACKUP_HOUR ?? 1);
mkdirSync(dataDir, { recursive: true });

const dbPath = join(dataDir, "team.sqlite");
requireDatabase("team-room", dbPath, backupDir);
const room = new Room(dbPath);
room.guestCalls = process.env.TEAM_GUEST_CALLS === "on";
console.log(`guest calls: ${room.guestCalls ? "on" : "off"}`);
// a mistake in the keys must not take the chat down: calls fall back to meet.jit.si links
let livekit: LivekitConfig | null = null;
try {
  livekit = livekitFromEnv(process.env);
} catch (e) {
  console.error(`LiveKit is off: ${e instanceof Error ? e.message : String(e)}`);
}
if (process.env.JAAS_APP_ID) console.error("JAAS_* is set, but calls through JaaS are gone since server 0.8: remove it from deploy/.env");
console.log(`calls: ${livekit ? `LiveKit ${livekit.url}` : "meet.jit.si links"}`);
if (livekit && !process.env.LIVEKIT_NODE_IP?.trim())
  console.error(
    "WARNING: LiveKit is on, but LIVEKIT_NODE_IP is empty. LiveKit will announce the container's address and media will not reach anyone. Set LIVEKIT_NODE_IP=<public IP of the host> in deploy/.env.",
  );
let callFrameAncestors: string[] = [];
try {
  callFrameAncestors = frameAncestorsFromEnv(process.env.TEAM_CALL_FRAME_ANCESTORS);
} catch (e) {
  console.error(`${e instanceof Error ? e.message : String(e)}; the call page opens only in bb on this machine and in a browser tab`);
}
const srv = startServer(room, { port: Number(process.env.PORT ?? 8787), dataDir, linearSecret: process.env.LINEAR_WEBHOOK_SECRET ?? null, livekit, callFrameAncestors });
console.log(`team-room listening on ${srv.url}, data ${dataDir}`);

const tick = () => {
  try {
    if (!backupDue(backupDir, backupHour)) return;
    const r = runBackup(room, dataDir, backupDir);
    console.log(`backup ${r.db}, files +${r.filesCopied}, pruned ${r.pruned.length}`);
  } catch (e) {
    console.error(`backup failed: ${e instanceof Error ? e.message : String(e)}`);
  }
};
setInterval(tick, 10 * 60_000);
tick();

for (const sig of ["SIGINT", "SIGTERM"] as const)
  process.on(sig, () => {
    srv.stop();
    room.close();
    process.exit(0);
  });
