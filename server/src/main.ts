// team-room server entry. Env:
//   TEAM_DATA_DIR    database and files (default ./data)
//   TEAM_BACKUP_DIR  daily backups (default $TEAM_DATA_DIR/backups)
//   TEAM_BACKUP_HOUR UTC hour after which the daily backup runs (default 1)
//   PORT             listen port (default 8787)
//   TEAM_GUEST_CALLS  "on" lets members call agents their owners opened; anything else: only owners
//   LINEAR_WEBHOOK_SECRET  signing secret of the Linear webhook; without it POST /api/hooks/linear is 404
//   TEAM_ALLOW_NEW_DB "1": start an empty room even though the backup dir holds copies of one
import { join } from "node:path";
import { mkdirSync } from "node:fs";
import { backupDue, runBackup } from "./backup";
import { missingDatabase } from "./guard";
import { startServer } from "./http";
import { Room } from "./room";

const dataDir = process.env.TEAM_DATA_DIR ?? "./data";
const backupDir = process.env.TEAM_BACKUP_DIR ?? join(dataDir, "backups");
const backupHour = Number(process.env.TEAM_BACKUP_HOUR ?? 1);
mkdirSync(dataDir, { recursive: true });

const dbPath = join(dataDir, "team.sqlite");
const missing = missingDatabase(dbPath, backupDir, process.env.TEAM_ALLOW_NEW_DB === "1");
if (missing) {
  console.error(`team-room: ${missing}`);
  process.exit(1);
}
const room = new Room(dbPath);
room.guestCalls = process.env.TEAM_GUEST_CALLS === "on";
console.log(`guest calls: ${room.guestCalls ? "on" : "off"}`);
const srv = startServer(room, { port: Number(process.env.PORT ?? 8787), dataDir, linearSecret: process.env.LINEAR_WEBHOOK_SECRET ?? null });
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
