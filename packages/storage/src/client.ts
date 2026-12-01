import { Database } from "bun:sqlite";
import { chmodSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { drizzle, type BunSQLiteDatabase } from "drizzle-orm/bun-sqlite";
import { migrate } from "drizzle-orm/bun-sqlite/migrator";
import { resolveFootonHome } from "./settings";

export type FootonDb = BunSQLiteDatabase<Record<string, never>>;
export type StorageConnection = {
  path: string;
  sqlite: Database;
  db: FootonDb;
  close: () => void;
};

const migrationsFolder = fileURLToPath(new URL("../drizzle", import.meta.url));

export function resolveDatabasePath(path?: string) {
  const configuredPath = path ?? process.env.FOOTON_DB_PATH;
  if (!configuredPath) return join(resolveFootonHome(), "foot.sqlite");
  return configuredPath === ":memory:" ? configuredPath : resolve(configuredPath);
}

function prepareDirectory(path: string) {
  const directory = dirname(path);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
}

function connect(path: string, create: boolean, readOnly = false): StorageConnection {
  const memory = path === ":memory:";
  if (!memory) {
    if (!create && !existsSync(path)) {
      throw new Error(`Footon database not found at ${path}; run footon system init`);
    }
    if (create) prepareDirectory(path);
  }

  const sqlite = readOnly
    ? new Database(path, { create: false, readonly: true })
    : new Database(path, { create: memory || create, readwrite: true });
  try {
    if (!memory && !readOnly) chmodSync(path, 0o600);
    sqlite.exec(readOnly
      ? "PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;"
      : "PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL;");
    const db = drizzle({ client: sqlite });
    return { path, sqlite, db, close: () => sqlite.close() };
  } catch (error) {
    sqlite.close();
    throw error;
  }
}

/** Opens an existing database; it never silently creates an empty production file. */
export function openStorage(path?: string): StorageConnection {
  const resolvedPath = resolveDatabasePath(path);
  return connect(resolvedPath, resolvedPath === ":memory:");
}

/** Opens an existing database without write access or write-oriented PRAGMA changes. */
export function openStorageReadOnly(path?: string): StorageConnection {
  const resolvedPath = resolveDatabasePath(path);
  if (resolvedPath === ":memory:") throw new Error("Read-only storage requires an existing database file");
  return connect(resolvedPath, false, true);
}

/** Applies checked-in Drizzle migrations to an already-open connection. */
export function migrateDatabase(db: FootonDb) {
  migrate(db, { migrationsFolder });
}

/** Explicit migration entry point; may create the configured database file. */
export function migrateStorage(path?: string) {
  const connection = connect(resolveDatabasePath(path), true);
  try {
    migrateDatabase(connection.db);
  } finally {
    connection.close();
  }
}

export function databaseHealth() {
  const path = resolveDatabasePath();
  if (!existsSync(path)) return { path, status: "not_initialized", ok: false } as const;
  const connection = openStorageReadOnly(path);
  try {
    const integrity = connection.sqlite.query<{ quick_check: string }, []>("PRAGMA quick_check").all();
    const foreignKeyViolations = connection.sqlite.query("PRAGMA foreign_key_check").all().length;
    const table = connection.sqlite.query("SELECT 1 FROM sqlite_master WHERE name='__drizzle_migrations'").get();
    const applied = table ? connection.sqlite.query<{ created_at: number }, []>("SELECT created_at FROM __drizzle_migrations ORDER BY created_at").all().map(row => row.created_at) : [];
    const journal = JSON.parse(readFileSync(join(migrationsFolder, "meta", "_journal.json"), "utf8")) as { entries: { when: number }[] };
    const expected = journal.entries.map(row => row.when);
    const prefix = applied.every((when, i) => when === expected[i]);
    const healthy = integrity.length === 1 && integrity[0].quick_check === "ok" && foreignKeyViolations === 0 && prefix;
    const ok = healthy && applied.length === expected.length;
    return { path, ok, status: ok ? "ready" : healthy ? "migrations_pending" : "invalid", applied: applied.length, expected: expected.length, foreignKeyViolations } as const;
  } finally { connection.close(); }
}
