// Start-up guard: the room never quietly starts on an empty database where a
// real one is expected. A wrong mount or data path would otherwise come up as
// a fresh room with a new instance id, and every bb would reload into it.
import { existsSync, readdirSync, statSync } from "node:fs";
import { isCopyName } from "./backup";

/**
 * Null when the room may open `dbPath`. An error text when the database file is
 * missing (or empty: zero bytes is not a room) but `backupDir` holds copies of a
 * room: this host had a database, so a missing one is a mistake, not a first
 * start. `allowNew` (TEAM_ALLOW_NEW_DB=1) starts an empty room anyway.
 */
export function missingDatabase(dbPath: string, backupDir: string, allowNew: boolean): string | null {
  if ((existsSync(dbPath) && statSync(dbPath).size > 0) || allowNew) return null;
  const copies = existsSync(backupDir) ? readdirSync(backupDir).filter((f) => isCopyName(f)).sort() : [];
  if (!copies.length) return null;
  return (
    `no database at ${dbPath}, but ${backupDir} has ${copies.length} copies of a room (latest ${copies.at(-1)}). ` +
    `Refusing to start an empty room: check the data mount, or restore a copy (README, "Восстановление"). ` +
    `To start empty on purpose, set TEAM_ALLOW_NEW_DB=1 once.`
  );
}

/** main.ts and team-admin: exit with the reason instead of creating an empty room. */
export function requireDatabase(prog: string, dbPath: string, backupDir: string, env: Record<string, string | undefined> = process.env) {
  const missing = missingDatabase(dbPath, backupDir, env.TEAM_ALLOW_NEW_DB === "1");
  if (!missing) return;
  console.error(`${prog}: ${missing}`);
  process.exit(1);
}
