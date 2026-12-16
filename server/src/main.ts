// team-room server entry. Env:
//   TEAM_DATA_DIR    database and files (default ./data)
//   TEAM_BACKUP_DIR  daily backups (default $TEAM_DATA_DIR/backups)
//   TEAM_BACKUP_HOUR UTC hour after which the daily backup runs (default 1)
//   PORT             listen port (default 8787)
//   TEAM_GUEST_CALLS  "on" lets members call agents their owners opened; anything else: only owners
//   LINEAR_WEBHOOK_SECRET  signing secret of the Linear webhook; without it POST /api/hooks/linear is 404
//   JAAS_APP_ID, JAAS_KEY_ID, JAAS_PRIVATE_KEY_B64  calls through JaaS (8x8); without them a call is a meet.jit.si link
//   TEAM_ALLOW_NEW_DB "1": start an empty room even though the backup dir holds copies of one
import { join } from "node:path";
import { mkdirSync } from "node:fs";
import { backupDue, runBackup } from "./backup";
import { requireDatabase } from "./guard";
import { jaasFromEnv, type JaasConfig } from "./calls";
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
let jaas: JaasConfig | null = null;
try {
  jaas = jaasFromEnv(process.env);
} catch (e) {
  console.error(`JaaS is off: ${e instanceof Error ? e.message : String(e)}`);
}
console.log(`calls: ${jaas ? "JaaS" : "meet.jit.si links"}`);
const srv = startServer(room, { port: Number(process.env.PORT ?? 8787), dataDir, linearSecret: process.env.LINEAR_WEBHOOK_SECRET ?? null, jaas });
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
