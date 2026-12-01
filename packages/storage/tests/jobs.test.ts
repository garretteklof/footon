import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Database } from "bun:sqlite";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { migrate } from "drizzle-orm/bun-sqlite/migrator";
import { addAthlete } from "../src/athletes";
import { migrateDatabase, migrateStorage, openStorage, type StorageConnection } from "../src/client";
import { claimGarmin, finishJob, getGarminClaim, listDueJobs, recoverDeadGarminClaim, releaseGarmin, wakeDeferredGarminJobs } from "../src/jobs";
import { syncClaims, syncJobs, type JobKind } from "../src/job-schema";

const directories: string[] = [];
afterEach(() => { for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }); });
function temporaryDirectory() {
  const directory = mkdtempSync(join(tmpdir(), "footon-jobs-test-"));
  directories.push(directory);
  return directory;
}

const now = "2026-01-01T00:00:00.000Z";
const jobKey = (userId: string, kind: JobKind = "incremental", method = "sso") => ({ userId, provider: "garmin", method, kind });

function addJob(storage: StorageConnection, overrides: Partial<typeof syncJobs.$inferInsert> & Pick<typeof syncJobs.$inferInsert, "userId" | "kind">) {
  storage.db.insert(syncJobs).values({
    provider: "garmin", method: "sso", enabled: true, cadenceSeconds: 3600, nextDueAt: now,
    createdAt: now, updatedAt: now, ...overrides,
  }).run();
}

test("listDueJobs returns enabled due policy rows in deterministic due order", () => {
  const path = join(temporaryDirectory(), "due.sqlite");
  migrateStorage(path);
  const storage = openStorage(path);
  try {
    addAthlete(storage.db, { id: "b", name: "B", timezone: "UTC" });
    addAthlete(storage.db, { id: "a", name: "A", timezone: "UTC" });
    addJob(storage, { userId: "a", kind: "metrics" });
    addJob(storage, { userId: "a", kind: "enrichment" });
    addJob(storage, { userId: "b", kind: "incremental" });
    addJob(storage, { userId: "a", kind: "history" });
    addJob(storage, { userId: "a", kind: "metrics", method: "personal", enabled: false, nextDueAt: "2025-01-01T00:00:00.000Z" });
    addJob(storage, { userId: "b", kind: "metrics", nextDueAt: "2026-01-02T00:00:00.000Z" });

    expect(listDueJobs(storage.db, now).map(job => `${job.userId}/${job.kind}`))
      .toEqual(["a/enrichment", "a/history", "a/metrics", "b/incremental"]);
    expect(listDueJobs(storage.db, now, 2).map(job => `${job.userId}/${job.kind}`)).toEqual(["a/enrichment", "a/history"]);
  } finally { storage.close(); }
});

test("credential repair wakes only authentication and binding deferrals and clears stale outcome", () => {
  const path = join(temporaryDirectory(), "resume.sqlite");
  migrateStorage(path);
  const storage = openStorage(path);
  try {
    addAthlete(storage.db, { id: "a", name: "A", timezone: "UTC" });
    addAthlete(storage.db, { id: "b", name: "B", timezone: "UTC" });
    const future = "2026-01-01T01:00:00.000Z";
    addJob(storage, { userId: "a", kind: "incremental", nextDueAt: future, lastOutcome: "deferred", lastError: "deferred:auth" });
    addJob(storage, { userId: "a", kind: "metrics", nextDueAt: future, lastOutcome: "deferred", lastError: "deferred:binding" });
    addJob(storage, { userId: "a", kind: "history", nextDueAt: future, lastOutcome: "deferred", lastError: "deferred:throttle" });
    addJob(storage, { userId: "b", kind: "incremental", nextDueAt: future, lastOutcome: "deferred", lastError: "deferred:auth" });

    expect(wakeDeferredGarminJobs(storage.db, "a", now)).toBe(2);
    expect(storage.sqlite.query("SELECT kind,last_outcome,last_error,next_due_at FROM sync_jobs WHERE user_id='a' ORDER BY kind").all()).toEqual([
      { kind: "history", last_outcome: "deferred", last_error: "deferred:throttle", next_due_at: future },
      { kind: "incremental", last_outcome: null, last_error: null, next_due_at: now },
      { kind: "metrics", last_outcome: null, last_error: null, next_due_at: now },
    ]);
  } finally { storage.close(); }
});
test("two connections competing for one athlete claim produce exactly one winner", () => {
  const path = join(temporaryDirectory(), "claims.sqlite");
  migrateStorage(path);
  const first = openStorage(path);
  const second = openStorage(path);
  try {
    addAthlete(first.db, { id: "a", name: "A", timezone: "UTC" });
    addAthlete(first.db, { id: "b", name: "B", timezone: "UTC" });

    expect(claimGarmin(first.db, "a", "owner-1")).toMatchObject({ owner: "owner-1", pid: process.pid });
    expect(claimGarmin(second.db, "a", "owner-2")).toBeUndefined();
    expect(claimGarmin(first.db, "a", "owner-1")?.owner).toBe("owner-1");
    expect(claimGarmin(second.db, "b", "owner-2")).toMatchObject({ owner: "owner-2" });

    expect(releaseGarmin(second.db, "a", "owner-2")).toBe(false);
    expect(releaseGarmin(first.db, "a", "owner-1")).toBe(true);
    expect(claimGarmin(second.db, "a", "owner-2")).toMatchObject({ owner: "owner-2" });
  } finally {
    first.close();
    second.close();
  }
});

test("two processes racing for one SQLite claim have exactly one winner", async () => {
  const directory = temporaryDirectory();
  const path = join(directory, "process-claims.sqlite"), gate = join(directory, "go");
  migrateStorage(path);
  const storage = openStorage(path);
  addAthlete(storage.db, { id: "a", name: "A", timezone: "UTC" });
  storage.close();

  const source = `
    import { existsSync, writeFileSync } from "node:fs";
    import { openStorage, claimGarmin } from "@footon/storage";
    const db = openStorage(process.env.TEST_DB_PATH);
    writeFileSync(process.env.TEST_READY, "ready");
    while (!existsSync(process.env.TEST_GATE)) await Bun.sleep(2);
    console.log(claimGarmin(db.db, "a", process.env.TEST_OWNER) ? "won" : "lost");
    db.close();
  `;
  const children = ["one", "two"].map(owner => {
    const ready = join(directory, `${owner}.ready`);
    return Bun.spawn([process.execPath, "--eval", source], {
      env: { ...process.env, TEST_DB_PATH: path, TEST_GATE: gate, TEST_READY: ready, TEST_OWNER: owner },
      stdout: "pipe", stderr: "pipe",
    });
  });
  for (const owner of ["one", "two"]) {
    const ready = join(directory, `${owner}.ready`);
    for (let attempt = 0; attempt < 500 && !existsSync(ready); attempt++) await Bun.sleep(2);
    expect(existsSync(ready)).toBe(true);
  }
  writeFileSync(gate, "go");
  const results = await Promise.all(children.map(async child => ({
    code: await child.exited,
    stdout: await new Response(child.stdout).text(),
    stderr: await new Response(child.stderr).text(),
  })));
  expect(results.map(result => result.code)).toEqual([0, 0]);
  expect(results.map(result => result.stdout.trim()).sort()).toEqual(["lost", "won"]);
});

test("a provably dead owner is reclaimed conditionally and can no longer finish or release", () => {
  const path = join(temporaryDirectory(), "dead-owner.sqlite");
  migrateStorage(path);
  const first = openStorage(path);
  const second = openStorage(path);
  try {
    addAthlete(second.db, { id: "a", name: "A", timezone: "UTC" });
    addJob(second, { userId: "a", kind: "incremental" });
    const dead = spawnSync(process.execPath, ["-e", "process.exit(0)"]);
    const deadPid = dead.pid;
    if (!deadPid) throw new Error("child process PID unavailable");
    second.db.insert(syncClaims).values({ userId: "a", provider: "garmin", owner: "old", pid: deadPid, acquiredAt: now }).run();

    expect(claimGarmin(first.db, "a", "new")).toMatchObject({ owner: "new", pid: process.pid });
    const outcome = { status: "complete" as const, nextDueAt: "2026-01-01T01:00:00.000Z" };
    expect(finishJob(second.db, jobKey("a"), "old", outcome)).toBe(false);
    expect(releaseGarmin(second.db, "a", "old")).toBe(false);
    expect(finishJob(second.db, jobKey("a"), "new", outcome)).toBe(true);
    expect(releaseGarmin(second.db, "a", "new")).toBe(true);
  } finally {
    first.close();
    second.close();
  }
});

test("claim diagnostics show uncertain owners and explicit recovery refuses them", () => {
  const path = join(temporaryDirectory(), "claim-recovery.sqlite");
  migrateStorage(path);
  const storage = openStorage(path);
  try {
    addAthlete(storage.db, { id: "a", name: "A", timezone: "UTC" });
    claimGarmin(storage.db, "a", "current-owner");

    expect(getGarminClaim(storage.db, "a")).toMatchObject({ userId: "a", pid: process.pid, pidStatus: "present_or_unverifiable" });
    expect(recoverDeadGarminClaim(storage.db, "a")).toBe("owner_alive_or_unverifiable");
    expect(getGarminClaim(storage.db, "a")).toMatchObject({ pid: process.pid });
    releaseGarmin(storage.db, "a", "current-owner");

    const dead = spawnSync(process.execPath, ["-e", "process.exit(0)"]);
    if (!dead.pid) throw new Error("child process PID unavailable");
    storage.db.insert(syncClaims).values({ userId: "a", provider: "garmin", owner: "dead-owner", pid: dead.pid, acquiredAt: now }).run();
    expect(getGarminClaim(storage.db, "a")).toMatchObject({ pid: dead.pid, pidStatus: "dead" });
    expect(recoverDeadGarminClaim(storage.db, "a")).toBe("released");
    expect(getGarminClaim(storage.db, "a")).toBeUndefined();
  } finally { storage.close(); }
});

test("finishJob persists outcomes and preserves the last success timestamp", () => {
  const path = join(temporaryDirectory(), "finish.sqlite");
  migrateStorage(path);
  const storage = openStorage(path);
  try {
    addAthlete(storage.db, { id: "a", name: "A", timezone: "UTC" });
    addJob(storage, { userId: "a", kind: "incremental", nextDueAt: "2026-01-01T00:00:00.000Z" });
    expect(claimGarmin(storage.db, "a", "owner")).toBeDefined();

    expect(finishJob(storage.db, jobKey("a"), "someone-else", { status: "complete", nextDueAt: "2026-01-01T01:00:00.000Z" })).toBe(false);
    expect(finishJob(storage.db, jobKey("a"), "owner", { status: "complete", nextDueAt: "2026-01-01T01:00:00.000Z" })).toBe(true);
    const completed = storage.db.select().from(syncJobs).get()!;
    expect(completed).toMatchObject({ nextDueAt: "2026-01-01T01:00:00.000Z", lastOutcome: "complete", lastError: null });
    expect(completed.lastSuccessAt).toBe(completed.lastAttemptAt);

    expect(finishJob(storage.db, jobKey("a"), "owner", { status: "failed", nextDueAt: "2026-01-01T02:00:00.000Z", error: "provider unavailable" })).toBe(true);
    expect(storage.db.select().from(syncJobs).get()).toMatchObject({
      nextDueAt: "2026-01-01T02:00:00.000Z", lastOutcome: "failed", lastSuccessAt: completed.lastSuccessAt, lastError: "provider unavailable",
    });
    expect(finishJob(storage.db, jobKey("a", "history"), "owner", { status: "complete", nextDueAt: now })).toBe(false);
  } finally { storage.close(); }
});

test("upgrade from the prior schema preserves records and cascades job rows with the athlete", () => {
  const directory = temporaryDirectory();
  const path = join(directory, "upgrade.sqlite");
  const prior = join(directory, "prior-drizzle");
  const current = fileURLToPath(new URL("../drizzle", import.meta.url));
  cpSync(current, prior, { recursive: true });
  const journalPath = join(prior, "meta", "_journal.json");
  const journal = JSON.parse(readFileSync(journalPath, "utf8")) as { entries: { idx: number; tag: string }[] };
  journal.entries = journal.entries.filter(entry => entry.idx < 9);
  writeFileSync(journalPath, JSON.stringify(journal));
  for (const file of readdirSync(prior)) {
    if (Number.parseInt(file.slice(0, 4), 10) >= 9) rmSync(join(prior, file));
  }

  const raw = new Database(path, { create: true });
  try {
    raw.exec("PRAGMA foreign_keys = ON;");
    migrate(drizzle({ client: raw }), { migrationsFolder: prior });
    raw.query("INSERT INTO users (id, created_at, display_name, timezone) VALUES (?, ?, ?, ?)").run("a", now, "A", "UTC");
    raw.query("INSERT INTO identities (platform, external_id, user_id) VALUES ('garmin', 'external-a', 'a')").run();
    raw.query("INSERT INTO sync_state (user_id, provider, dataset, last_attempt_at, status) VALUES ('a', 'garmin', 'activities', ?, 'complete')").run(now);
    expect(raw.query<{ name: string }, []>("PRAGMA table_info(sync_state)").all().map(column => column.name)).toContain("deferred_until");
  } finally { raw.close(); }

  const storage = openStorage(path);
  try {
    migrateDatabase(storage.db);
    expect(storage.sqlite.query("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('sync_jobs','sync_claims') ORDER BY name").all())
      .toEqual([{ name: "sync_claims" }, { name: "sync_jobs" }]);
    expect(storage.sqlite.query("SELECT id, display_name FROM users").all()).toEqual([{ id: "a", display_name: "A" }]);
    expect(storage.sqlite.query("SELECT external_id FROM identities").all()).toEqual([{ external_id: "external-a" }]);
    expect(storage.sqlite.query("SELECT status FROM sync_state").all()).toEqual([{ status: "complete" }]);
    expect(storage.sqlite.query("PRAGMA foreign_key_check").all()).toEqual([]);

    addJob(storage, { userId: "a", kind: "incremental" });
    expect(claimGarmin(storage.db, "a", "owner")).toBeDefined();
    storage.sqlite.query("DELETE FROM users WHERE id = 'a'").run();
    expect(storage.sqlite.query("SELECT COUNT(*) AS count FROM sync_jobs").get()).toEqual({ count: 0 });
    expect(storage.sqlite.query("SELECT COUNT(*) AS count FROM sync_claims").get()).toEqual({ count: 0 });
  } finally { storage.close(); }
});
