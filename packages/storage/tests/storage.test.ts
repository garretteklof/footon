import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { resolveFootonHome } from "../src/settings";
import { migrateDatabase, migrateStorage, openStorage, openStorageReadOnly, resolveDatabasePath } from "../src/client";
import { addAthlete } from "../src/athletes";
import { syncState } from "../src/sync-schema";

const directories: string[] = [];
afterEach(() => { for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }); });
function temporaryDirectory() {
  const directory = mkdtempSync(join(tmpdir(), "footon-storage-test-"));
  directories.push(directory);
  return directory;
}

test("default path is state-directory-relative and FOOTON_DB_PATH overrides it", () => {
  const expected = join(resolveFootonHome(), "foot.sqlite");
  expect(resolveDatabasePath()).toBe(expected);
  const previous = process.env.FOOTON_DB_PATH;
  try {
    process.env.FOOTON_DB_PATH = "/tmp/footon-override.sqlite";
    expect(resolveDatabasePath()).toBe(resolve("/tmp/footon-override.sqlite"));
  } finally {
    if (previous === undefined) delete process.env.FOOTON_DB_PATH;
    else process.env.FOOTON_DB_PATH = previous;
  }
});

test("openStorage uses the FOOTON_DB_PATH override", () => {
  const path = join(temporaryDirectory(), "override.sqlite");
  migrateStorage(path);
  const previous = process.env.FOOTON_DB_PATH;
  try {
    process.env.FOOTON_DB_PATH = path;
    const storage = openStorage();
    expect(storage.path).toBe(resolve(path));
    storage.close();
  } finally {
    if (previous === undefined) delete process.env.FOOTON_DB_PATH;
    else process.env.FOOTON_DB_PATH = previous;
  }
});
test("opening an absent production path fails without creating an empty database", () => {
  const path = join(temporaryDirectory(), "missing.sqlite");
  expect(() => openStorage(path)).toThrow("database not found");
  expect(existsSync(path)).toBe(false);
});

test("read-only storage permits queries and rejects writes", () => {
  const path = join(temporaryDirectory(), "read-only.sqlite");
  migrateStorage(path);
  const writable = openStorage(path);
  addAthlete(writable.db, { id: "read-only-user", name: "Read Only", timezone: "UTC" });
  writable.close();

  const readonly = openStorageReadOnly(path);
  try {
    expect(readonly.db.select().from(syncState).all()).toEqual([]);
    expect(() => addAthlete(readonly.db, { id: "blocked-user", name: "Blocked", timezone: "UTC" })).toThrow();
    expect(readonly.sqlite.query("SELECT id FROM users").all()).toEqual([{ id: "read-only-user" }]);
  } finally {
    readonly.close();
  }
});

test("Drizzle migrates an isolated in-memory database with shared tables and safe SQLite settings", () => {
  const storage = openStorage(":memory:");
  try {
    migrateDatabase(storage.db);
    expect(storage.sqlite.query<{ foreign_keys: number }, []>("PRAGMA foreign_keys").get()?.foreign_keys).toBe(1);
    expect(storage.sqlite.query<{ timeout: number }, []>("PRAGMA busy_timeout").get()?.timeout).toBe(5000);
    expect(storage.sqlite.query("PRAGMA foreign_key_check").all()).toEqual([]);
    addAthlete(storage.db, { id: "test-user", name: "Test User", timezone: "UTC" });
    expect(storage.sqlite.query("SELECT id, display_name FROM users").get()).toEqual({ id: "test-user", display_name: "Test User" });
    expect(storage.sqlite.query("SELECT name FROM sqlite_master WHERE type='table' AND name='training_refresh_state'").get()).not.toBeNull();
    for (const table of ["vitals_observations", "athlete_profiles", "completed_activities"]) {
      expect(storage.sqlite.query("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(table)).toEqual({ name: table });
    }
    expect(storage.sqlite.query("SELECT name FROM sqlite_master WHERE type='table' AND name='sync_state'").get()).toEqual({ name: "sync_state" });
    addAthlete(storage.db, { id: "sync-user", name: "Sync User", timezone: "UTC" });
    storage.db.insert(syncState).values({
      userId: "sync-user", provider: "garmin", dataset: "activities",
      lastSuccessfulEnd: "2026-10-24", lastAttemptAt: "2026-10-24T12:00:00.000Z",
      status: "complete", lastError: null,
    }).run();
    expect(storage.db.select().from(syncState).get()).toMatchObject({
      userId: "sync-user", provider: "garmin", dataset: "activities",
      lastSuccessfulEnd: "2026-10-24", status: "complete",
    });
  } finally {
    storage.close();
  }
});
