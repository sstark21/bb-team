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

const COPY_RE = { daily: /^team-\d{4}-\d{2}-\d{2}\.sqlite$/, predeploy: /^predeploy-\d{8}T\d{6}Z\.sqlite$/ };

/** A finished copy of the room in the backup dir: a daily one, a predeploy one, or (no kind) either. */
export function isCopyName(name: string, kind?: keyof typeof COPY_RE): boolean {
  return kind ? COPY_RE[kind].test(name) : COPY_RE.daily.test(name) || COPY_RE.predeploy.test(name);
}

export function dayStamp(d = new Date()) {
  return d.toISOString().slice(0, 10);
}

export function runBackup(room: Room, dataDir: string, backupDir: string, now = new Date()): { db: string; filesCopied: number; pruned: string[] } {
  mkdirSync(backupDir, { recursive: true });
  const db = join(backupDir, `team-${dayStamp(now)}.sqlite`);
  copyDatabase((to) => room.backupTo(to), db);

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

  const copies = readdirSync(backupDir).filter((f) => isCopyName(f, "daily")).sort();
  const pruned = copies.slice(0, Math.max(0, copies.length - KEEP));
  for (const f of pruned) rmSync(join(backupDir, f), { force: true });
  return { db, filesCopied, pruned };
}

/**
 * A consistent copy of the database at `path`, written under a temporary name
 * so a copy that failed half-way is never mistaken for a finished one.
 */
function copyDatabase(vacuumInto: (path: string) => void, path: string) {
  const tmp = `${path}.partial`;
  rmSync(tmp, { force: true });
  vacuumInto(tmp);
  // A restored copy must not look like the live database: clients compare this id and reload.
  const copy = new Database(tmp);
  copy.query(`INSERT INTO meta (key, value) VALUES ('instance', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(randomBytes(8).toString("hex"));
  copy.close();
  renameSync(tmp, path);
}

/**
 * The live database opened read-only: no migrations, no writes. deploy.sh runs
 * `stats` and `backup --predeploy` from the NEW image while the old container
 * still serves the room, so they must not change the schema under it.
 */
function openReadOnly(dbPath: string): Database {
  if (!existsSync(dbPath) || statSync(dbPath).size === 0) throw new Error(`no database at ${dbPath}`);
  return new Database(dbPath, { readonly: true });
}

export type RoomStats = { instance: string; last_event_id: number; messages: number; members: number };

/** What deploy.sh compares before and after replacing the container: the same copy, nothing lost. */
export function readStats(dbPath: string): RoomStats {
  const db = openReadOnly(dbPath);
  try {
    const one = <T>(sql: string) => db.query(sql).get() as T;
    return {
      instance: one<{ value: string } | null>(`SELECT value FROM meta WHERE key = 'instance'`)?.value ?? "",
      last_event_id: one<{ n: number | null }>(`SELECT MAX(id) n FROM events`).n ?? 0,
      messages: one<{ n: number }>(`SELECT COUNT(*) n FROM messages`).n,
      members: one<{ n: number }>(`SELECT COUNT(*) n FROM members`).n,
    };
  } finally {
    db.close();
  }
}

export const formatStats = (s: RoomStats) => `instance=${s.instance} last_event_id=${s.last_event_id} messages=${s.messages} members=${s.members}`;

/**
 * Copy taken right before a deploy: `predeploy-<UTC time>.sqlite` next to the
 * daily copies. A separate name, so a second deploy on the same day does not
 * overwrite the daily copy with a database the first deploy may have broken.
 * Reads the live database read-only. Keeps the last KEEP_PREDEPLOY.
 */
export function runPredeployCopy(dbPath: string, backupDir: string, now = new Date()): { db: string; pruned: string[] } {
  mkdirSync(backupDir, { recursive: true });
  const stamp = now.toISOString().replace(/[-:]/g, "").slice(0, 15) + "Z";
  const db = join(backupDir, `predeploy-${stamp}.sqlite`);
  const src = openReadOnly(dbPath);
  try {
    copyDatabase((to) => src.query(`VACUUM INTO ?`).run(to), db);
  } finally {
    src.close();
  }
  const copies = readdirSync(backupDir).filter((f) => isCopyName(f, "predeploy")).sort();
  const pruned = copies.slice(0, Math.max(0, copies.length - KEEP_PREDEPLOY));
  for (const f of pruned) rmSync(join(backupDir, f), { force: true });
  return { db, pruned };
}

/** True when today's (UTC) copy is missing and it is past `hour` UTC. */
export function backupDue(backupDir: string, hour: number, now = new Date()): boolean {
  if (now.getUTCHours() < hour) return false;
  return !existsSync(join(backupDir, `team-${dayStamp(now)}.sqlite`));
}
