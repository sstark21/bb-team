import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { KEEP_PREDEPLOY, runPredeployCopy } from "../src/backup";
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
  // a database in place always opens
  mkdirSync(join(dir, "data"));
  writeFileSync(db, "");
  expect(missingDatabase(db, backups, false)).toBeNull();
});

test("a predeploy copy alone also counts as a room that existed", () => {
  const backups = join(dir, "backups");
  mkdirSync(backups);
  writeFileSync(join(backups, "predeploy-20261215T101500Z.sqlite"), "");
  expect(missingDatabase(join(dir, "team.sqlite"), backups, false)).toContain("predeploy-20261215T101500Z.sqlite");
});

test("predeploy copies: a new instance id, kept apart from the daily copies, the last few kept", () => {
  const room = new Room(join(dir, "team.sqlite"));
  const backups = join(dir, "backups");
  mkdirSync(backups);
  writeFileSync(join(backups, "team-2026-12-01.sqlite"), "daily");
  const before = room.stats();
  let last = "";
  for (let i = 0; i < KEEP_PREDEPLOY + 2; i++) last = runPredeployCopy(room, backups, new Date(Date.UTC(2026, 11, 15, 10, i))).db;
  const files = readdirSync(backups).sort();
  expect(files.filter((f) => f.startsWith("predeploy-"))).toHaveLength(KEEP_PREDEPLOY);
  expect(files).toContain("team-2026-12-01.sqlite");
  expect(last.endsWith("predeploy-20261215T100600Z.sqlite")).toBe(true);
  const copy = new Database(last, { readonly: true });
  const inst = (copy.query(`SELECT value FROM meta WHERE key = 'instance'`).get() as { value: string }).value;
  copy.close();
  expect(inst).not.toBe(before.instance);
  expect(room.stats()).toEqual(before);
  room.close();
});
