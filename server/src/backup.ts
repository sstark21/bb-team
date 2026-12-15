// Daily backup: a consistent SQLite copy (VACUUM INTO) plus a mirror of the
// content-addressed files directory. Files never change once written, so the
// mirror only copies new ones. Keeps the last KEEP database copies.
import { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Room } from "./room";

export const KEEP = 14;
/** Copies taken by deploy.sh right before it replaces the container. */
export const KEEP_PREDEPLOY = 5;

export function dayStamp(d = new Date()) {
  return d.toISOString().slice(0, 10);
}

export function runBackup(room: Room, dataDir: string, backupDir: string, now = new Date()): { db: string; filesCopied: number; pruned: string[] } {
  mkdirSync(backupDir, { recursive: true });
  const db = join(backupDir, `team-${dayStamp(now)}.sqlite`);
  copyDatabase(room, db);

  let filesCopied = 0;
  const src = join(dataDir, "files");
  const dst = join(backupDir, "files");
  if (existsSync(src)) {
    for (const dir of readdirSync(src)) {
      const sd = join(src, dir);
      if (!statSync(sd).isDirectory()) continue;
      mkdirSync(join(dst, dir), { recursive: true });
      for (const f of readdirSync(sd)) {
        const to = join(dst, dir, f);
        if (!existsSync(to)) {
          copyFileSync(join(sd, f), to);
          filesCopied++;
        }
      }
    }
  }

  const copies = readdirSync(backupDir).filter((f) => /^team-\d{4}-\d{2}-\d{2}\.sqlite$/.test(f)).sort();
  const pruned = copies.slice(0, Math.max(0, copies.length - KEEP));
  for (const f of pruned) rmSync(join(backupDir, f), { force: true });
  return { db, filesCopied, pruned };
}

/**
 * A consistent copy of the database at `path`, written under a temporary name
 * so a copy that failed half-way is never mistaken for a finished one.
 */
function copyDatabase(room: Room, path: string) {
  const tmp = `${path}.partial`;
  rmSync(tmp, { force: true });
  room.backupTo(tmp);
  // A restored copy must not look like the live database: clients compare this id and reload.
  const copy = new Database(tmp);
  copy.query(`INSERT INTO meta (key, value) VALUES ('instance', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(randomBytes(8).toString("hex"));
  copy.close();
  renameSync(tmp, path);
}

/**
 * Copy taken right before a deploy: `predeploy-<UTC time>.sqlite` next to the
 * daily copies. A separate name, so a second deploy on the same day does not
 * overwrite the daily copy with a database the first deploy may have broken.
 * Keeps the last KEEP_PREDEPLOY.
 */
export function runPredeployCopy(room: Room, backupDir: string, now = new Date()): { db: string; pruned: string[] } {
  mkdirSync(backupDir, { recursive: true });
  const stamp = now.toISOString().replace(/[-:]/g, "").slice(0, 15) + "Z";
  const db = join(backupDir, `predeploy-${stamp}.sqlite`);
  copyDatabase(room, db);
  const copies = readdirSync(backupDir).filter((f) => /^predeploy-\d{8}T\d{6}Z\.sqlite$/.test(f)).sort();
  const pruned = copies.slice(0, Math.max(0, copies.length - KEEP_PREDEPLOY));
  for (const f of pruned) rmSync(join(backupDir, f), { force: true });
  return { db, pruned };
}

/** True when today's (UTC) copy is missing and it is past `hour` UTC. */
export function backupDue(backupDir: string, hour: number, now = new Date()): boolean {
  if (now.getUTCHours() < hour) return false;
  return !existsSync(join(backupDir, `team-${dayStamp(now)}.sqlite`));
}
