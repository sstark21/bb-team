import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { isCopyName, KEEP_PREDEPLOY, readStats, runPredeployCopy } from "../src/backup";
import { missingDatabase } from "../src/guard";
import { Room } from "../src/room";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "team-guard-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

test("a missing database with backups next to it is refused", () => {
  const db = join(dir, "data", "team.sqlite");
  const backups = join(dir, "backups");
  // first start: no database and no copies, the room may be created
  expect(missingDatabase(db, backups, false)).toBeNull();
  mkdirSync(backups);
  writeFileSync(join(backups, "notes.txt"), "");
  expect(missingDatabase(db, backups, false)).toBeNull();
  writeFileSync(join(backups, "team-2026-12-14.sqlite"), "");
  expect(missingDatabase(db, backups, false)).toContain("team-2026-12-14.sqlite");
  expect(missingDatabase(db, backups, true)).toBeNull();
  // a zero-byte file is not a room
  mkdirSync(join(dir, "data"));
  writeFileSync(db, "");
  expect(missingDatabase(db, backups, false)).not.toBeNull();
  // a database in place always opens
  writeFileSync(db, "SQLite format 3\0");
  expect(missingDatabase(db, backups, false)).toBeNull();
});

test("a predeploy copy alone also counts as a room that existed", () => {
  const backups = join(dir, "backups");
  mkdirSync(backups);
  writeFileSync(join(backups, "predeploy-20261215T101500Z.sqlite"), "");
  expect(missingDatabase(join(dir, "team.sqlite"), backups, false)).toContain("predeploy-20261215T101500Z.sqlite");
});

test("copy names", () => {
  expect(isCopyName("team-2026-12-14.sqlite")).toBe(true);
  expect(isCopyName("predeploy-20261215T101500Z.sqlite", "predeploy")).toBe(true);
  expect(isCopyName("predeploy-20261215T101500Z.sqlite", "daily")).toBe(false);
  expect(isCopyName("team-2026-12-14.sqlite.partial")).toBe(false);
  expect(isCopyName("team.sqlite")).toBe(false);
});

test("stats and predeploy copy never create a database", () => {
  const db = join(dir, "team.sqlite");
  expect(() => readStats(db)).toThrow("no database");
  expect(() => runPredeployCopy(db, join(dir, "backups"))).toThrow("no database");
  expect(readdirSync(dir)).toEqual(["backups"]);
});

test("predeploy copies: a new instance id, kept apart from the daily copies, the last few kept", () => {
  const dbPath = join(dir, "team.sqlite");
  const room = new Room(dbPath);
  room.addMember("ann");
  const backups = join(dir, "backups");
  mkdirSync(backups);
  writeFileSync(join(backups, "team-2026-12-01.sqlite"), "daily");
  const before = readStats(dbPath);
  expect(before.members).toBe(1);
  expect(before.last_event_id).toBeGreaterThan(0);
  let last = "";
  for (let i = 0; i < KEEP_PREDEPLOY + 2; i++) last = runPredeployCopy(dbPath, backups, new Date(Date.UTC(2026, 11, 15, 10, i))).db;
  const files = readdirSync(backups).sort();
  expect(files.filter((f) => f.startsWith("predeploy-"))).toHaveLength(KEEP_PREDEPLOY);
  expect(files).toContain("team-2026-12-01.sqlite");
  expect(last.endsWith("predeploy-20261215T100600Z.sqlite")).toBe(true);
  const copy = new Database(last, { readonly: true });
  const inst = (copy.query(`SELECT value FROM meta WHERE key = 'instance'`).get() as { value: string }).value;
  copy.close();
  expect(inst).not.toBe(before.instance);
  expect(readStats(dbPath)).toEqual(before);
  room.close();
});
