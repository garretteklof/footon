import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { GarminRateLimitError } from "@footon/garmin";
import { addAthlete, claimGarmin, garminTokenPath, migrateDatabase, openStorage, syncJobs, type StorageConnection } from "@footon/storage";
import { readProviderState, recordProviderAuthenticated, recordProviderStop } from "@footon/sync";
import { configureSyncSchedule, runDueSync, type RunnerClient } from "../src/run-due";
import { resumeDeferredGarminJobs } from "../src/garmin";

const homes: string[] = [];
const connections: StorageConnection[] = [];
afterEach(() => {
  for (const connection of connections.splice(0)) connection.close();
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

const start = new Date("2026-12-01T12:00:00.000Z");
let clock = start;

function fixture(ids: [string, string][] = [["alice", "101"], ["bob", "201"]]) {
  clock = start;
  const home = mkdtempSync(join(tmpdir(), "footon-run-due-"));
  homes.push(home);
  const storage = openStorage(":memory:");
  connections.push(storage);
  migrateDatabase(storage.db);
  for (const [id, externalId] of ids) {
    addAthlete(storage.db, { id, name: id, timezone: "UTC" });
    storage.sqlite.query("INSERT INTO identities (platform, external_id, user_id) VALUES ('garmin', ?, ?)").run(externalId, id);
    const token = garminTokenPath(id, home);
    mkdirSync(dirname(token), { recursive: true, mode: 0o700 });
    writeFileSync(token, "{}\n", { mode: 0o600 });
  }
  return { home, storage, ctx: { db: storage.db, home, now: () => clock } };
}

const key = (date: string) => Number(date.replaceAll("-", ""));
function activity(date: string) {
  return {
    activityId: key(date), activityName: "Run", startTimeGMT: `${date}T12:00:00Z`, startTimeLocal: `${date}T07:00:00`,
    activityType: { typeKey: "running" }, distance: 5000, duration: 1800,
  };
}

function fake(profileId: number, options: { delayMs?: number; fail?: boolean } = {}) {
  const calls: { dataset: string; start: string }[] = [];
  const garmin = {
    profile: {
      get: async () => {
        calls.push({ dataset: "profile", start: "" });
        if (options.delayMs) await new Promise(resolve => setTimeout(resolve, options.delayMs));
        return { profileId };
      },
      measurementSystem: async () => "metric",
    },
    activities: {
      count: async () => 1,
      list: async () => { calls.push({ dataset: "history-list", start: "" }); return [activity("2024-01-01")]; },
      listByDate: async (date: string) => { calls.push({ dataset: "activities", start: date }); if (options.fail) throw new Error("fixture failure"); return [activity(date)]; },
      splits: async () => ({}),
      heartRateInTimezones: async () => ({}),
      powerInTimezones: async () => ({}),
      weather: async () => ({}),
    },
    wellness: {
      restingHeartRate: async (date: string) => { calls.push({ dataset: "rhr", start: date }); return [{ calendarDate: date, value: 52 }]; },
      hrvRange: async (date: string) => ({ hrvSummaries: [{ calendarDate: date, lastNightAvg: 42 }] }),
      sleepDaily: async (date: string) => [{ calendarDate: date, values: { totalSleepTimeInSeconds: 28_800 } }],
    },
    weight: { list: async () => ({ dailyWeightSummaries: [] }) },
    training: { maxMetricsRange: async () => [], readiness: async () => [], racePredictions: async () => ({}) },
  };
  return { garmin: garmin as unknown as RunnerClient, calls };
}

function addJob(storage: StorageConnection, userId: string, kind: "history" | "incremental" | "enrichment" | "metrics", due: string, extra: Partial<typeof syncJobs.$inferInsert> = {}) {
  storage.db.insert(syncJobs).values({
    userId, provider: "garmin", method: "sso", kind, enabled: true,
    cadenceSeconds: kind === "history" ? null : 3600, nextDueAt: due,
    createdAt: start.toISOString(), updatedAt: start.toISOString(), ...extra,
  }).run();
}

test("maxJobs cannot exceed the hard per-invocation cap", async () => {
  const x = fixture(Array.from({ length: 9 }, (_, i): [string, string] => [`athlete${i}`, `${101 + i}`]));
  const clients = Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`athlete${i}`, fake(101 + i)]));
  for (let i = 0; i < 9; i++) addJob(x.storage, `athlete${i}`, "incremental", start.toISOString());

  const report = await runDueSync(x.ctx, { maxJobs: 100, openClient: async athlete => clients[athlete.id].garmin });

  expect(report.jobs).toHaveLength(8);
  expect(report.jobs.every(job => job.status === "empty" || job.status === "complete")).toBe(true);
});

test("runs one job per athlete in turn before a second job for the same athlete", async () => {
  const x = fixture();
  addJob(x.storage, "alice", "incremental", "2026-12-01T11:00:00.000Z");
  addJob(x.storage, "alice", "history", "2026-12-01T11:01:00.000Z", { historyStart: "2026-11-30", historyEnd: "2026-12-01" });
  addJob(x.storage, "bob", "incremental", "2026-12-01T11:02:00.000Z");
  addJob(x.storage, "bob", "history", "2026-12-01T11:03:00.000Z", { historyStart: "2026-11-30", historyEnd: "2026-12-01" });
  const clients = { alice: fake(101), bob: fake(201) };

  const report = await runDueSync(x.ctx, { maxJobs: 4, openClient: async athlete => clients[athlete.id as "alice" | "bob"].garmin });

  expect(report.jobs.map(job => `${job.userId}/${job.kind}`))
    .toEqual(["alice/incremental", "bob/incremental", "alice/history", "bob/history"]);
  expect(report.jobs.every(job => job.status === "complete")).toBe(true);
  expect(x.storage.sqlite.query("SELECT COUNT(*) AS count FROM sync_claims").get()).toEqual({ count: 0 });
});

test("one athlete's auth failure is deferred without any provider call while the other succeeds", async () => {
  const x = fixture();
  recordProviderStop(x.storage.db, "bob", "sso", { kind: "auth", message: "Garmin authentication failed", retryAfter: null }, start);
  addJob(x.storage, "alice", "incremental", start.toISOString());
  addJob(x.storage, "bob", "incremental", start.toISOString());
  const clients = { alice: fake(101), bob: fake(201) };

  const report = await runDueSync(x.ctx, { openClient: async athlete => clients[athlete.id as "alice" | "bob"].garmin });

  expect(report.jobs).toMatchObject([
    { userId: "alice", status: "complete" },
    { userId: "bob", status: "deferred" },
  ]);
  expect(clients.alice.calls.length).toBeGreaterThan(0);
  expect(clients.bob.calls).toEqual([]);
  expect(report.jobs[1].nextDueAt).toBe("2026-12-01T13:00:00.000Z");
  expect(x.storage.sqlite.query("SELECT last_error FROM sync_jobs WHERE user_id='bob'").get()).toEqual({ last_error: "deferred:auth" });
  recordProviderAuthenticated(x.storage.db, "bob", "sso", start);
  expect(resumeDeferredGarminJobs(x.ctx, "bob")).toBe(1);
  expect(x.storage.sqlite.query("SELECT last_outcome,last_error,next_due_at FROM sync_jobs WHERE user_id='bob'").get())
    .toEqual({ last_outcome: null, last_error: null, next_due_at: start.toISOString() });
});

test("a binding stop from the initial account probe is persisted and suppresses later provider calls", async () => {
  const x = fixture([["alice", "101"]]);
  addJob(x.storage, "alice", "incremental", start.toISOString());
  const wrongAccount = fake(999);

  const first = await runDueSync(x.ctx, { openClient: async () => wrongAccount.garmin });

  expect(first.jobs[0]).toMatchObject({ status: "deferred", error: "The authenticated Garmin account does not match this Footon athlete" });
  expect(wrongAccount.calls.map(call => call.dataset)).toEqual(["profile"]);
  expect(readProviderState(x.storage.db, "alice", "sso")).toMatchObject({ outcome: "binding", checkedAt: start.toISOString() });

  clock = new Date("2026-12-01T13:01:00.000Z");
  x.storage.sqlite.query("UPDATE sync_jobs SET next_due_at = ? WHERE kind = 'incremental'").run(clock.toISOString());
  const retryClient = fake(101);
  const second = await runDueSync(x.ctx, { openClient: async () => retryClient.garmin });

  expect(second.jobs[0].status).toBe("deferred");
  expect(retryClient.calls).toEqual([]);
});

test("history discovery verifies the bound account before requesting its data", async () => {
  const x = fixture([["alice", "101"]]);
  addJob(x.storage, "alice", "history", start.toISOString());
  const wrongAccount = fake(999);

  const report = await runDueSync(x.ctx, { openClient: async () => wrongAccount.garmin });

  expect(report.jobs[0].status).toBe("deferred");
  expect(wrongAccount.calls.map(call => call.dataset)).toEqual(["profile"]);
  expect(readProviderState(x.storage.db, "alice", "sso")).toMatchObject({ outcome: "binding" });
});

test("a live cooldown defers one athlete exactly until Retry-After and resumes afterwards", async () => {
  const x = fixture();
  const until = "2026-12-01T12:30:00.000Z";
  recordProviderStop(x.storage.db, "bob", "sso", { kind: "throttle", message: "rate limited", retryAfter: until }, start);
  addJob(x.storage, "alice", "incremental", start.toISOString());
  addJob(x.storage, "bob", "incremental", start.toISOString());
  const clients = { alice: fake(101), bob: fake(201) };
  const openClient = async (athlete: { id: string }) => clients[athlete.id as "alice" | "bob"].garmin;

  const first = await runDueSync(x.ctx, { openClient });
  expect(first.jobs[1]).toMatchObject({ userId: "bob", status: "deferred", nextDueAt: until });
  expect(clients.bob.calls).toEqual([]);
  expect(x.storage.sqlite.query("SELECT last_error FROM sync_jobs WHERE user_id='bob'").get()).toEqual({ last_error: "deferred:throttle" });
  recordProviderAuthenticated(x.storage.db, "bob", "sso", start);
  expect(resumeDeferredGarminJobs(x.ctx, "bob")).toBe(0);
  expect(x.storage.sqlite.query("SELECT next_due_at FROM sync_jobs WHERE user_id='bob'").get()).toEqual({ next_due_at: until });

  clock = new Date(until);
  const second = await runDueSync(x.ctx, { openClient });
  expect(second.jobs).toMatchObject([{ userId: "bob", status: "complete" }]);
  expect(clients.bob.calls.length).toBeGreaterThan(0);
});

test("an athlete claimed by another process is skipped and left to that owner", async () => {
  const x = fixture();
  addJob(x.storage, "alice", "incremental", start.toISOString());
  addJob(x.storage, "bob", "incremental", start.toISOString());
  expect(claimGarmin(x.storage.db, "bob", "other-process")).toBeDefined();
  const clients = { alice: fake(101), bob: fake(201) };

  const report = await runDueSync(x.ctx, { openClient: async athlete => clients[athlete.id as "alice" | "bob"].garmin });

  expect(report.jobs).toMatchObject([
    { userId: "alice", status: "complete" },
    { userId: "bob", status: "skipped" },
  ]);
  expect(clients.bob.calls).toEqual([]);
  expect(x.storage.sqlite.query("SELECT owner FROM sync_claims").get()).toEqual({ owner: "other-process" });
});

test("missing credentials stop scheduled work without opening a provider client", async () => {
  const x = fixture([["alice", "101"]]);
  addJob(x.storage, "alice", "incremental", start.toISOString());
  unlinkSync(garminTokenPath("alice", x.home));
  const client = fake(101);

  const report = await runDueSync(x.ctx, { openClient: async () => client.garmin });

  expect(report.jobs).toMatchObject([{ status: "deferred", error: "Garmin credentials are not configured; authenticate this athlete" }]);
  expect(client.calls).toEqual([]);
});

test("preflight storage errors stay generic instead of persisting internal text as auth failures", async () => {
  const x = fixture([["alice", "101"]]);
  addJob(x.storage, "alice", "incremental", start.toISOString());
  x.storage.sqlite.exec("DROP TABLE sync_state");

  const report = await runDueSync(x.ctx, { openClient: async () => fake(101).garmin });
  const job = x.storage.sqlite.query("SELECT last_outcome, last_error FROM sync_jobs").get();

  expect(report.jobs).toMatchObject([{ userId: "alice", status: "failed", error: "Garmin job failed; details were omitted" }]);
  expect(job).toEqual({ last_outcome: "failed", last_error: "Garmin job failed; details were omitted" });
  expect(JSON.stringify(job)).not.toContain("sync_state");
});

test("deadline exhaustion waits for the in-flight request before releasing its claim", async () => {
  const x = fixture([["alice", "101"]]);
  addJob(x.storage, "alice", "incremental", start.toISOString());
  const client = fake(101, { delayMs: 100 });

  const pending = runDueSync(x.ctx, {
    openClient: async () => client.garmin,
    deadline: new Date(start.getTime() + 50),
  });
  await new Promise(resolve => setTimeout(resolve, 60));
  expect(x.storage.sqlite.query("SELECT COUNT(*) AS count FROM sync_claims").get()).toEqual({ count: 1 });
  const report = await pending;

  expect(report.jobs).toMatchObject([{ userId: "alice", status: "deferred" }]);
  expect(report.jobs[0].error).toContain("budget exhausted");
  expect(x.storage.sqlite.query("SELECT COUNT(*) AS count FROM sync_claims").get()).toEqual({ count: 0 });
});

test("a failed job backs off from one minute and doubles up to the cap without waiting", async () => {
  const x = fixture([["alice", "101"]]);
  addJob(x.storage, "alice", "incremental", start.toISOString(), {
    lastOutcome: "failed", lastAttemptAt: "2026-12-01T11:58:00.000Z", nextDueAt: "2026-12-01T12:00:00.000Z",
  });
  const client = fake(101, { fail: true });
  const before = Date.now();

  const report = await runDueSync(x.ctx, { openClient: async () => client.garmin });

  expect(Date.now() - before).toBeLessThan(2000);
  expect(report.jobs[0]).toMatchObject({ status: "failed", nextDueAt: "2026-12-01T12:04:00.000Z" });
});

test("a partial final history window is retried instead of marked complete", async () => {
  const x = fixture([["alice", "101"]]);
  addJob(x.storage, "alice", "history", start.toISOString(), { historyStart: "2026-12-01", historyEnd: "2026-12-01" });
  const client = fake(101, { fail: true });

  const report = await runDueSync(x.ctx, { openClient: async () => client.garmin });

  expect(report.jobs[0]).toMatchObject({ status: "partial", nextDueAt: "2026-12-01T12:01:00.000Z" });
  expect(x.storage.sqlite.query("SELECT last_outcome FROM sync_jobs WHERE kind = 'history'").get()).toEqual({ last_outcome: "partial" });
});

test("a persistently failing history window does not block later windows", async () => {
  const x = fixture([["alice", "101"]]);
  addJob(x.storage, "alice", "history", start.toISOString(), { historyStart: "2024-01-01", historyEnd: "2024-07-01" });
  const client = fake(101, { fail: true });
  const openClient = async () => client.garmin;

  for (let attempt = 0; attempt < 3; attempt++) {
    await runDueSync(x.ctx, { openClient });
    x.storage.sqlite.query("UPDATE sync_jobs SET next_due_at = ? WHERE kind = 'history'").run(start.toISOString());
  }
  const report = await runDueSync(x.ctx, { openClient });

  expect(report.jobs[0]).toMatchObject({ status: "partial" });
  expect(client.calls.filter(call => call.dataset === "activities").map(call => call.start)).toContain("2024-03-31");
});

test("history resumes from coverage: a committed window is not fetched again and duplicates are not written", async () => {
  const x = fixture([["alice", "101"]]);
  addJob(x.storage, "alice", "history", start.toISOString(), { historyStart: "2024-01-01", historyEnd: "2024-04-01" });
  const client = fake(101);
  const openClient = async () => client.garmin;

  const first = await runDueSync(x.ctx, { openClient });
  expect(first.jobs[0]).toMatchObject({ status: "partial" });
  const firstActivities = client.calls.filter(call => call.dataset === "activities");
  expect(firstActivities).toHaveLength(1);
  expect(firstActivities[0].start).toBe("2024-01-01");

  x.storage.sqlite.query("UPDATE sync_jobs SET next_due_at = ? WHERE kind = 'history'").run(start.toISOString());
  const second = await runDueSync(x.ctx, { openClient });

  expect(second.jobs[0]).toMatchObject({ status: "complete" });
  const allActivities = client.calls.filter(call => call.dataset === "activities");
  expect(allActivities.map(call => call.start)).toEqual(["2024-01-01", "2024-03-31"]);
  expect(x.storage.sqlite.query("SELECT COUNT(*) AS count FROM completed_activities").get()).toEqual({ count: 2 });
});

test("history discovery is pinned once so a resumed job does not move its start boundary", async () => {
  const x = fixture([["alice", "101"]]);
  addJob(x.storage, "alice", "history", start.toISOString());
  const client = fake(101);
  const first = await runDueSync(x.ctx, { openClient: async () => client.garmin });
  expect(first.jobs[0].status).toBe("partial");
  expect(x.storage.sqlite.query("SELECT history_start, history_end FROM sync_jobs WHERE kind = 'history'").get())
    .toEqual({ history_start: "2024-01-01", history_end: "2026-12-01" });

  x.storage.sqlite.query("UPDATE sync_jobs SET next_due_at = ? WHERE kind = 'history'").run(start.toISOString());
  await runDueSync(x.ctx, { openClient: async () => client.garmin });
  expect(client.calls.filter(call => call.dataset === "history-list")).toHaveLength(1);
});

test("a history rate-limit wait defers to Retry-After when it cannot fit the invocation deadline", async () => {
  const x = fixture([["alice", "101"]]);
  addJob(x.storage, "alice", "history", start.toISOString(), { historyStart: "2026-11-30", historyEnd: "2026-11-30" });
  const client = fake(101);
  let calls = 0;
  client.garmin.activities.listByDate = async () => {
    calls++;
    throw new GarminRateLimitError("limited", 0.1);
  };
  const waited: number[] = [];
  const report = await runDueSync(x.ctx, {
    openClient: async () => client.garmin,
    deadline: new Date(start.getTime() + 250),
    wait: async ms => { waited.push(ms); clock = new Date(clock.getTime() + ms); },
  });

  expect(report.jobs[0]).toMatchObject({ status: "deferred" });
  expect(report.jobs[0]?.nextDueAt).toBe("2026-12-01T12:00:00.300Z");
  expect(readProviderState(x.storage.db, "alice", "sso")?.cooldownUntil).toBe("2026-12-01T12:00:00.300Z");
  expect(waited).toEqual([100, 100]);
  expect(calls).toBe(3);
  expect(x.storage.sqlite.query("SELECT COUNT(*) AS count FROM sync_claims").get()).toEqual({ count: 0 });
});

test("a scheduled recent import cannot wait past the invocation budget on a rate limit", async () => {
  const x = fixture([["alice", "101"]]);
  addJob(x.storage, "alice", "incremental", start.toISOString());
  const client = fake(101);
  client.garmin.activities.listByDate = async () => { throw new GarminRateLimitError("limited", 2); };
  const report = await runDueSync(x.ctx, {
    openClient: async () => client.garmin,
    deadline: new Date(start.getTime() + 250),
    wait: async () => { throw new Error("This wait exceeds the budget"); },
  });
  expect(report.jobs[0]).toMatchObject({ status: "deferred", nextDueAt: "2026-12-01T12:00:02.000Z" });
  expect(readProviderState(x.storage.db, "alice", "sso")?.cooldownUntil).toBe("2026-12-01T12:00:02.000Z");
});

 test("history-only configuration preserves prior cadence choices and never opts in omitted jobs", () => {
  const x = fixture([["alice", "101"]]);
  configureSyncSchedule(x.ctx, "alice", { incrementalMinutes: 30, enrichmentMinutes: 0, metricsMinutes: 120 });
  const before = x.storage.sqlite.query<{ kind: string; enabled: number; cadence_seconds: number | null }, []>(
    "SELECT kind, enabled, cadence_seconds FROM sync_jobs ORDER BY kind",
  ).all();

  configureSyncSchedule(x.ctx, "alice", { history: "all" });

  const after = x.storage.sqlite.query<{ kind: string; enabled: number; cadence_seconds: number | null }, []>(
    "SELECT kind, enabled, cadence_seconds FROM sync_jobs WHERE kind != 'history' ORDER BY kind",
  ).all();
  expect(after).toEqual(before);
  expect(x.storage.sqlite.query("SELECT kind FROM sync_jobs WHERE kind = 'history'").get()).toEqual({ kind: "history" });
});

test("configure opts an athlete in idempotently and queues history once with a pinned range", () => {
  const x = fixture([["alice", "101"]]);
  const first = configureSyncSchedule(x.ctx, "alice", { incrementalMinutes: 30, history: { startDate: "2024-01-01", endDate: "2024-02-01" } });
  expect(first).toEqual({ athleteId: "alice", enabled: ["incremental"], historyQueued: true });
  const rows = x.storage.sqlite.query<{ kind: string; cadence_seconds: number | null; history_start: string | null }, []>(
    "SELECT kind, cadence_seconds, history_start FROM sync_jobs ORDER BY kind",
  ).all();
  expect(rows).toEqual([
    { kind: "history", cadence_seconds: null, history_start: "2024-01-01" },
    { kind: "incremental", cadence_seconds: 1800, history_start: null },
  ]);

  clock = new Date("2026-12-01T13:00:00.000Z");
  configureSyncSchedule(x.ctx, "alice", { incrementalMinutes: 30 });
  expect(x.storage.sqlite.query("SELECT next_due_at FROM sync_jobs WHERE kind = 'incremental'").get())
    .toEqual({ next_due_at: "2026-12-01T12:00:00.000Z" });
  expect(configureSyncSchedule(x.ctx, "alice", { incrementalMinutes: 0 }).enabled).toEqual([]);
  expect(x.storage.sqlite.query("SELECT enabled FROM sync_jobs WHERE kind = 'incremental'").get()).toEqual({ enabled: 0 });
});


test("rechecks due work under the claim after another runner finishes it", async () => {
  const x = fixture();
  for (const id of ["alice", "bob"]) configureSyncSchedule(x.ctx, id, { incrementalMinutes: 30 });
  const alice = fake(101), bob = fake(201);
  let started!: () => void, release!: () => void;
  const aliceStarted = new Promise<void>(resolve => { started = resolve; });
  const aliceWait = new Promise<void>(resolve => { release = resolve; });
  const first = runDueSync(x.ctx, { openClient: async athlete => {
    if (athlete.id === "alice") { started(); await aliceWait; return alice.garmin; }
    return bob.garmin;
  } });
  await aliceStarted;
  try {
    await runDueSync(x.ctx, { openClient: async () => bob.garmin });
  } finally { release(); }
  await first;
  expect(bob.calls.filter(call => call.dataset === "activities")).toHaveLength(1);
});

test("refuses schedule edits while a run owns an athlete, without preventing another athlete's edits", () => {
  const x = fixture();
  expect(claimGarmin(x.storage.db, "alice", "active")).toBeDefined();
  expect(() => configureSyncSchedule(x.ctx, "alice", { history: "all" })).toThrow("Another Footon Garmin command");
  expect(configureSyncSchedule(x.ctx, "bob", { history: "all" }).historyQueued).toBe(true);
});

test("successful history is finished, not a recurring job a decade later", async () => {
  const x = fixture([["alice", "101"]]);
  const history = { startDate: "2026-11-30", endDate: "2026-11-30" };
  configureSyncSchedule(x.ctx, "alice", { history });
  const client = fake(101);
  await runDueSync(x.ctx, { openClient: async () => client.garmin });
  clock = new Date("2037-01-01T00:00:00.000Z");
  expect((await runDueSync(x.ctx)).jobs).toEqual([]);
  configureSyncSchedule(x.ctx, "alice", { history });
  expect((await runDueSync(x.ctx, { openClient: async () => client.garmin })).jobs[0]?.status).toBe("complete");
  expect(client.calls.filter(call => call.dataset === "activities")).toHaveLength(1);
});


test("throttled history discovery leaves the range unpinned and makes no dataset requests", async () => {
  const x = fixture([["alice", "101"]]);
  configureSyncSchedule(x.ctx, "alice", { history: "all" });
  const client = fake(101);
  client.garmin.activities.count = async () => { throw new GarminRateLimitError("fixture", 120); };
  const report = await runDueSync(x.ctx, { openClient: async () => client.garmin });
  expect(report.jobs[0]).toMatchObject({ status: "deferred", nextDueAt: "2026-12-01T12:02:00.000Z" });
  expect(client.calls.map(call => call.dataset)).toEqual(["profile"]);
  expect(x.storage.sqlite.query("SELECT history_start, history_end FROM sync_jobs").get()).toEqual({ history_start: null, history_end: null });
});
