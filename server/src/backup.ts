// Daily backup: a consistent SQLite copy (VACUUM INTO) plus a mirror of the
// content-addressed files directory. Files never change once written, so the
// mirror only copies new ones. Keeps the last KEEP database copies.
import { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Room } from "./room";

export const KEEP = 14;

export function dayStamp(d = new Date()) {
  return d.toISOString().slice(0, 10);
}

export function runBackup(room: Room, dataDir: string, backupDir: string, now = new Date()): { db: string; filesCopied: number; pruned: string[] } {
  mkdirSync(backupDir, { recursive: true });
  const db = join(backupDir, `team-${dayStamp(now)}.sqlite`);
  // Written under a temporary name: a copy that failed half-way is not mistaken for today's backup.
  const tmp = `${db}.partial`;
  rmSync(tmp, { force: true });
  room.backupTo(tmp);
  // A restored copy must not look like the live database: clients compare this id and reload.
  const copy = new Database(tmp);
  copy.query(`INSERT INTO meta (key, value) VALUES ('instance', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(randomBytes(8).toString("hex"));
  copy.close();
  renameSync(tmp, db);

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

/** True when today's (UTC) copy is missing and it is past `hour` UTC. */
export function backupDue(backupDir: string, hour: number, now = new Date()): boolean {
  if (now.getUTCHours() < hour) return false;
  return !existsSync(join(backupDir, `team-${dayStamp(now)}.sqlite`));
}
