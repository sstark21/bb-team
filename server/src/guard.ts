// Start-up guard: the room never quietly starts on an empty database where a
// real one is expected. A wrong mount or data path would otherwise come up as
// a fresh room with a new instance id, and every bb would reload into it.
import { existsSync, readdirSync } from "node:fs";

const COPY_RE = /^(team-\d{4}-\d{2}-\d{2}|predeploy-\d{8}T\d{6}Z)\.sqlite$/;

/**
 * Null when the room may open `dbPath`. An error text when the database file is
 * missing but `backupDir` holds copies of a room: this host had a database, so
 * a missing one is a mistake, not a first start. `allowNew` (TEAM_ALLOW_NEW_DB=1)
 * starts an empty room anyway.
 */
export function missingDatabase(dbPath: string, backupDir: string, allowNew: boolean): string | null {
  if (existsSync(dbPath) || allowNew) return null;
  const copies = existsSync(backupDir) ? readdirSync(backupDir).filter((f) => COPY_RE.test(f)).sort() : [];
  if (!copies.length) return null;
  return (
    `no database at ${dbPath}, but ${backupDir} has ${copies.length} copies of a room (latest ${copies.at(-1)}). ` +
    `Refusing to start an empty room: check the data mount, or restore a copy (README, "Восстановление"). ` +
    `To start empty on purpose, set TEAM_ALLOW_NEW_DB=1.`
  );
}
