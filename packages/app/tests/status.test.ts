import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { addAthlete, garminTokenPath, migrateDatabase, openStorage, type StorageConnection } from "@footon/storage";
import { recordProviderAuthenticated, recordProviderStop } from "@footon/sync";
import type { AppContext } from "../src/garmin-capabilities";
import { getSyncStatus, type SyncStatus } from "../src/status";
import { configureSyncSchedule } from "../src/run-due";

const homes: string[] = [];
const connections: StorageConnection[] = [];
const now = new Date("2026-12-01T12:00:00Z");
const iso = now.toISOString();

afterEach(() => {
  for (const connection of connections.splice(0)) connection.close();
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

function fixture() {
  const home = mkdtempSync(join(tmpdir(), "footon-status-"));
  homes.push(home);
  const storage = openStorage(":memory:");
  migrateDatabase(storage.db);
  connections.push(storage);
  addAthlete(storage.db, { id: "alice", name: "Alice", timezone: "UTC" });
  addAthlete(storage.db, { id: "bob", name: "Bob", timezone: "America/Los_Angeles" });
  storage.sqlite.query("INSERT INTO identities (platform, external_id, user_id) VALUES ('garmin','101','alice')").run();
  const token = garminTokenPath("alice", home);
  mkdirSync(dirname(token), { recursive: true, mode: 0o700 });
  writeFileSync(token, "{}\n", { mode: 0o600 });
  const ctx: AppContext = { db: storage.db, home, now: () => now };
  return { ...storage, home, ctx, token };
}

function addJob(
  storage: StorageConnection,
  values: Partial<{
    kind: string; enabled: number; cadence: number | null; nextDueAt: string; lastAttemptAt: string | null;
    lastSuccessAt: string | null; lastOutcome: string | null; lastError: string | null;
    historyStart: string | null; historyEnd: string | null;
  }> = {},
) {
  storage.sqlite.query(`INSERT INTO sync_jobs
    (user_id, provider, method, kind, enabled, cadence_seconds, next_due_at, last_attempt_at, last_success_at,
     last_outcome, last_error, history_start, history_end, created_at, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    "alice", "garmin", "sso", values.kind ?? "incremental", values.enabled ?? 1, values.cadence === undefined ? 3600 : values.cadence,
    values.nextDueAt ?? iso, values.lastAttemptAt ?? null, values.lastSuccessAt ?? null,
    values.lastOutcome ?? null, values.lastError ?? null, values.historyStart ?? null, values.historyEnd ?? null, iso, iso,
  );
}

function addAttempt(storage: StorageConnection, dataset: string, startDate: string, endDate: string, status: "complete" | "empty") {
  storage.sqlite.query(`INSERT INTO sync_attempts
    (user_id, provider, dataset, start_date, end_date, attempted_at, status) VALUES (?,?,?,?,?,?,?)`)
    .run("alice", "garmin", dataset, startDate, endDate, iso, status);
}

function operation(status: SyncStatus, athleteId: string, method: "sso" | "personal", name: string) {
  return status.athletes.find(athlete => athlete.athlete.id === athleteId)!
    .operations.find(item => item.method === method && item.operation === name)!;
}

function athleteStatus(status: SyncStatus, athleteId: string) {
  return status.athletes.find(athlete => athlete.athlete.id === athleteId)!;
}

test("offline status exposes a blocked claim without its owner token", () => {
  const x = fixture();
  x.sqlite.query("INSERT INTO sync_claims (user_id, provider, owner, pid, acquired_at) VALUES ('alice','garmin','private-owner',?,?)")
    .run(process.pid, iso);

  const status = getSyncStatus(x.ctx, { athleteId: "alice" });

  expect(status.athletes[0].claim).toEqual({ pid: process.pid, acquiredAt: iso, pidStatus: "present_or_unverifiable" });
  expect(JSON.stringify(status)).not.toContain("private-owner");
});

test("defaults to every athlete and reports offline capability evidence", () => {
  const x = fixture();
  const status = getSyncStatus(x.ctx);

  expect(status.offline).toBe(true);
  expect(status.athletes.map(athlete => athlete.athlete.id)).toEqual(["alice", "bob"]);
  expect(status.athletes[0].operations).toHaveLength(14);
  expect(operation(status, "alice", "sso", "incremental")).toMatchObject({
    supported: true, configured: true, credential: "unverified", auth: "not_checked", binding: "bound",
    state: "never_attempted", blockedReason: null, due: false,
  });
  expect(operation(status, "bob", "sso", "incremental")).toMatchObject({
    supported: true, configured: false, credential: "absent", state: "not_configured", blockedReason: "not_configured",
  });
  expect(operation(status, "alice", "personal", "incremental")).toMatchObject({ supported: false, state: "unsupported" });

  const filtered = getSyncStatus(x.ctx, { athleteId: "bob" });
  expect(filtered.athletes.map(athlete => athlete.athlete.id)).toEqual(["bob"]);
  expect(() => getSyncStatus(x.ctx, { athleteId: "nobody" })).toThrow("Unknown athlete nobody");
});

test("distinguishes stale credentials, failed jobs, and deferred cooldowns without exposing raw errors", () => {
  const authentication = fixture();
  recordProviderStop(authentication.db, "alice", "sso", { kind: "auth", message: "raw token secret-abc", retryAfter: null }, now);
  const rejected = getSyncStatus(authentication.ctx);
  expect(operation(rejected, "alice", "sso", "incremental")).toMatchObject({
    credential: "stale", auth: "auth_failed", state: "blocked", blockedReason: "auth_failed",
  });
  expect(JSON.stringify(rejected)).not.toContain("secret-abc");

  utimesSync(authentication.token, new Date(now.getTime() + 60_000), new Date(now.getTime() + 60_000));
  expect(operation(getSyncStatus(authentication.ctx), "alice", "sso", "incremental")).toMatchObject({
    credential: "stale", auth: "auth_failed", state: "blocked", blockedReason: "auth_failed",
  });
  recordProviderAuthenticated(authentication.db, "alice", "sso", new Date(now.getTime() + 60_000));
  expect(operation(getSyncStatus(authentication.ctx), "alice", "sso", "incremental")).toMatchObject({
    credential: "verified", auth: "authenticated", state: "never_attempted", blockedReason: null, lastAttemptAt: null,
  });

  const throttled = fixture();
  const until = "2026-12-01T13:00:00.000Z";
  recordProviderStop(throttled.db, "alice", "sso", { kind: "throttle", message: "raw throttle secret-xyz", retryAfter: until }, now);
  expect(operation(getSyncStatus(throttled.ctx), "alice", "sso", "incremental")).toMatchObject({
    state: "deferred", blockedReason: "rate_limited", cooldownUntil: until,
  });

  const failed = fixture();
  addJob(failed, { kind: "metrics", nextDueAt: "2026-12-01T11:30:00.000Z", lastAttemptAt: "2026-12-01T11:00:00.000Z", lastOutcome: "failed", lastError: "raw job secret-def" });
  const failedStatus = getSyncStatus(failed.ctx);
  expect(operation(failedStatus, "alice", "sso", "metrics")).toMatchObject({
    state: "failed", blockedReason: "last_failure", due: true, lastAttemptAt: "2026-12-01T11:00:00.000Z",
    nextDueAt: "2026-12-01T11:30:00.000Z",
  });
  expect(athleteStatus(failedStatus, "alice").schedule[0]).toMatchObject({ kind: "metrics", due: true, hasError: true });
  expect(JSON.stringify(failedStatus)).not.toContain("secret-def");
});

test("enrichment state is deferred with a sanitized backlog and no raw message", () => {
  const x = fixture();
  x.sqlite.query(`INSERT INTO sync_state
    (user_id, provider, dataset, last_successful_end, last_attempt_at, status, last_error, deferred_until)
    VALUES (?,?,?,?,?,?,?,?)`)
    .run("alice", "garmin", "activity_detail", null, iso, "deferred", "raw enrich secret-ghi", "2026-12-01T13:00:00.000Z");

  const status = getSyncStatus(x.ctx);
  expect(operation(status, "alice", "sso", "enrichment")).toMatchObject({
    state: "deferred", blockedReason: "deferred", lastAttemptAt: iso,
  });
  expect(athleteStatus(status, "alice").enrichment).toMatchObject({
    status: "deferred", deferredUntil: "2026-12-01T13:00:00.000Z", hasError: true,
  });
  expect(JSON.stringify(status)).not.toContain("secret-ghi");
});

test("separates absent from zero observations and reports partial coverage and backlog", () => {
  const x = fixture();
  addAttempt(x, "activities", "2026-11-25", "2026-11-28", "complete");
  addAttempt(x, "sleep_duration", "2026-11-25", "2026-12-01", "empty");

  const athlete = athleteStatus(getSyncStatus(x.ctx), "alice");
  expect(athlete.coverage.range).toEqual({ startDate: "2026-11-25", endDate: "2026-12-01" });
  expect(athlete.coverage.datasets.activities).toMatchObject({
    status: "complete", observed: true, emptyObservation: false, complete: false, partial: true,
    uncovered: [{ startDate: "2026-11-29", endDate: "2026-12-01" }],
  });
  expect(athlete.coverage.datasets.sleep_duration).toMatchObject({
    status: "empty", observed: true, emptyObservation: true, complete: true, partial: false,
  });
  expect(athlete.coverage.datasets.hrv_rmssd).toMatchObject({
    status: "unattempted", observed: false, emptyObservation: false, complete: false, partial: false,
  });
  expect(athlete.backlog.uncoveredDatasetDays).toBe(24);
});

test("expired provider cooldown is not reported as blocking work", () => {
  const x = fixture();
  recordProviderStop(x.db, "alice", "sso", {
    kind: "throttle", message: "Garmin is rate limiting this account", retryAfter: "2026-12-01T11:59:00.000Z",
  }, now);

  expect(operation(getSyncStatus(x.ctx), "alice", "sso", "incremental")).toMatchObject({
    auth: "rate_limited", cooldownUntil: null, state: "never_attempted", blockedReason: null,
  });
});

test("re-queued completed history is shown as due", () => {
  const x = fixture();
  addJob(x, {
    kind: "history", cadence: null, nextDueAt: "2036-12-01T12:00:00.000Z",
    lastAttemptAt: "2026-11-30T00:00:00.000Z", lastSuccessAt: "2026-11-30T00:00:00.000Z",
    lastOutcome: "complete", historyStart: "2020-01-01", historyEnd: "2026-11-30",
  });

  configureSyncSchedule(x.ctx, "alice", { history: { startDate: "2025-01-01", endDate: "2026-12-01" } });

  expect(operation(getSyncStatus(x.ctx), "alice", "sso", "history")).toMatchObject({
    state: "due", due: true, nextDueAt: iso,
  });
});

test("includes schedule state, due times, and partial outcomes", () => {
  const x = fixture();
  addJob(x, {
    kind: "incremental", nextDueAt: "2026-12-01T13:00:00.000Z", lastAttemptAt: "2026-12-01T11:00:00.000Z",
    lastSuccessAt: "2026-12-01T10:00:00.000Z", lastOutcome: "partial",
  });
  addJob(x, {
    kind: "history", cadence: null, nextDueAt: "2026-12-02T00:00:00.000Z", lastAttemptAt: "2026-11-30T00:00:00.000Z",
    lastSuccessAt: "2026-11-30T00:00:00.000Z", lastOutcome: "complete",
    historyStart: "2020-01-01", historyEnd: "2026-11-30",
  });

  const status = getSyncStatus(x.ctx);
  expect(operation(status, "alice", "sso", "incremental")).toMatchObject({
    state: "partial", due: false, lastAttemptAt: "2026-12-01T11:00:00.000Z",
    lastSuccessAt: "2026-12-01T10:00:00.000Z", nextDueAt: "2026-12-01T13:00:00.000Z",
  });
  expect(operation(status, "alice", "sso", "history")).toMatchObject({ state: "complete", due: false });
  expect(athleteStatus(status, "alice").schedule).toEqual([
    expect.objectContaining({ kind: "incremental", enabled: true, cadenceSeconds: 3600, due: false, lastOutcome: "partial" }),
    expect.objectContaining({ kind: "history", cadenceSeconds: null, due: false, historyRange: { startDate: "2020-01-01", endDate: "2026-11-30" } }),
  ]);
});
