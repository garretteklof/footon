import { afterEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { getCompletedActivities } from "@footon/blocks";
import { GarminAuthError } from "@footon/garmin";
import { getSyncFreshness, migrateDatabase, openStorage, syncAttempts, syncState, addAthlete, type StorageConnection } from "@footon/storage";
import { getObservations } from "@footon/vitals";
import { bindGarminAccount } from "../src/account";
import { getIncrementalRange, runGarminIncrementalSync, runGarminSync, type GarminSyncClient } from "../src/sync";
import { readProviderState } from "../src/retry";

const connections: StorageConnection[] = [];
afterEach(() => { for (const connection of connections.splice(0)) connection.close(); });

function fixture() {
  const storage = openStorage(":memory:");
  migrateDatabase(storage.db);
  connections.push(storage);
  const users = [
    { id: "alice", name: "Alice", timezone: "America/Los_Angeles" },
    { id: "bob", name: "Bob", timezone: "UTC" },
  ];
  for (const user of users) addAthlete(storage.db, user);
  storage.sqlite.query("INSERT INTO identities (platform, external_id, user_id) VALUES ('garmin','101','alice')").run();
  return { db: storage.db, sqlite: storage.sqlite, users };
}

function fakeGarmin(overrides: Partial<{
  activities: unknown[];
  restingHeartRate: unknown[];
  hrv: unknown;
  sleep: unknown[];
  weight: unknown;
}> = {}) {
  const calls: string[] = [];
  const data = {
    activities: overrides.activities ?? [{
      activityId: 101, activityName: "Run", startTimeGMT: "2026-10-20T15:00:00Z",
      startTimeLocal: "2026-10-20T08:00:00", activityType: { typeKey: "running" },
      distance: 5000, duration: 1800,
    }],
    restingHeartRate: overrides.restingHeartRate ?? [{ calendarDate: "2026-10-20", value: 52 }],
    hrv: overrides.hrv ?? { hrvSummaries: [{ calendarDate: "2026-10-20", lastNightAvg: 42 }] },
    sleep: overrides.sleep ?? [{ calendarDate: "2026-10-20", values: { totalSleepTimeInSeconds: 28_800 } }],
    weight: overrides.weight ?? { dailyWeightSummaries: [{ summaryDate: "2026-10-20", allWeightMetrics: [{
      samplePk: 1234, calendarDate: "2026-10-20", timestampGMT: Date.parse("2026-10-20T14:00:00Z"), weight: 72_500,
    }] }] },
  };
  const garmin: GarminSyncClient = {
    profile: { get: async () => ({ profileId: 101 }) },
    activities: { listByDate: async (start, end) => { calls.push(`activities:${String(start)}:${String(end)}`); return data.activities as never[]; } },
    wellness: {
      restingHeartRate: async (start, end) => { calls.push(`rhr:${String(start)}:${String(end)}`); return data.restingHeartRate as never[]; },
      hrvRange: async (start, end) => { calls.push(`hrv:${String(start)}:${String(end)}`); return data.hrv as never; },
      sleepDaily: async (start, end) => { calls.push(`sleep:${String(start)}:${String(end)}`); return data.sleep as never[]; },
    },
    weight: { list: async (start, end) => { calls.push(`weight:${String(start)}:${String(end)}`); return data.weight as never; } },
  };
  return { garmin, calls, data };
}

const range = { startDate: "2026-10-20", endDate: "2026-10-20" };

test("imports all supported datasets, then reports unchanged repeats without duplicates", async () => {
  const x = fixture();
  const source = fakeGarmin();
  const request = { db: x.db, user: x.users[0], garmin: source.garmin, range };
  const first = await runGarminSync(request);
  const activityId = getCompletedActivities(x.db, "alice", range)[0]?.id;
  const observationId = getObservations(x.db, "alice", range)[0]?.id;
  if (!activityId || !observationId) throw new Error("Expected imported records");
  x.sqlite.query("UPDATE completed_activities SET note = ? WHERE id = ?").run("Activity note", activityId);
  x.sqlite.query("UPDATE vitals_observations SET note = ? WHERE id = ?").run("Vitals note", observationId);
  const second = await runGarminSync(request);

  expect(first.totals).toEqual({ imported: 5, updated: 0, unchanged: 0, skipped: 0, failed: 0 });
  expect(second.totals).toEqual({ imported: 0, updated: 0, unchanged: 5, skipped: 0, failed: 0 });
  expect(getCompletedActivities(x.db, "alice", range)).toHaveLength(1);
  expect(getCompletedActivities(x.db, "alice", range)[0]?.note).toBe("Activity note");
  expect(getObservations(x.db, "alice", range)).toHaveLength(4);
  expect(getObservations(x.db, "alice", range)[0]?.note).toBe("Vitals note");
  expect(source.calls.filter(call => call.startsWith("activities:")).length).toBe(2);
});

test("provider corrections update imported records and failures do not advance that dataset cursor", async () => {
  const x = fixture();
  const source = fakeGarmin();
  const request = { db: x.db, user: x.users[0], garmin: source.garmin, range };
  await runGarminSync(request);
  source.data.activities[0] = { ...(source.data.activities[0] as Record<string, unknown>), duration: 1810 };
  source.data.hrv = { hrvSummaries: [{ calendarDate: "2026-10-21", lastNightAvg: "bad" }] };
  const nextRange = { startDate: "2026-10-21", endDate: "2026-10-22" };
  const report = await runGarminSync({ ...request, range: nextRange });
  const hrvState = x.db.select().from(syncState).where(eq(syncState.dataset, "hrv_rmssd")).get();
  const activity = getCompletedActivities(x.db, "alice", range)[0];

  expect(report.datasets.hrv_rmssd?.failed).toBe(1);
  expect(report.datasets.activities?.updated).toBe(1);
  expect(activity?.durationSeconds).toBe(1810);
  expect(hrvState).toMatchObject({ lastSuccessfulEnd: "2026-10-20", status: "failed" });

  source.data.hrv = { hrvSummaries: [{ calendarDate: "2026-10-21", lastNightAvg: 44 }] };
  const resumed = await runGarminSync({ ...request, range: nextRange });
  const resumedHrvState = x.db.select().from(syncState).where(eq(syncState.dataset, "hrv_rmssd")).get();
  expect(resumed.datasets.hrv_rmssd?.imported).toBe(1);
  expect(resumedHrvState).toMatchObject({ lastSuccessfulEnd: "2026-10-22", status: "complete" });
});

test("dry-run validates records but writes neither domain data nor cursor state", async () => {
  const x = fixture();
  const source = fakeGarmin();
  const report = await runGarminSync({ db: x.db, user: x.users[0], garmin: source.garmin, range, dryRun: true });

  expect(report.dryRun).toBe(true);
  expect(report.totals.imported).toBe(5);
  expect(getCompletedActivities(x.db, "alice", range)).toEqual([]);
  expect(getObservations(x.db, "alice", range)).toEqual([]);
  expect(x.db.select().from(syncState).all()).toEqual([]);
  expect(x.db.select().from(syncAttempts).all()).toEqual([]);
});

test("an unbound athlete cannot import another athlete's Garmin account", async () => {
  const x = fixture();
  const source = fakeGarmin();
  await runGarminSync({ db: x.db, user: x.users[0], garmin: source.garmin, range });
  source.calls.length = 0;
  await expect(runGarminSync({ db: x.db, user: x.users[1], garmin: source.garmin, range })).rejects.toThrow("not bound");
  expect(source.calls).toEqual([]);

  expect(getCompletedActivities(x.db, "alice", range)).toHaveLength(1);
  expect(getCompletedActivities(x.db, "bob", range)).toHaveLength(0);
  expect(getObservations(x.db, "alice", range)).toHaveLength(4);
  expect(getObservations(x.db, "bob", range)).toHaveLength(0);
});

test("a different token for a bound athlete is rejected before requesting or recording datasets", async () => {
  const x = fixture();
  const source = fakeGarmin();
  source.garmin.profile.get = async () => ({ profileId: 102 });
  await expect(runGarminSync({ db: x.db, user: x.users[0], garmin: source.garmin, range })).rejects.toThrow("does not match");
  expect(source.calls).toEqual([]);
  expect(getCompletedActivities(x.db, "alice", range)).toEqual([]);
  expect(x.db.select().from(syncState).all()).toMatchObject([{ dataset: "provider:sso", status: "failed", lastError: "binding" }]);
});

test("binding is idempotent and refuses to reassign a profile or replace a binding", async () => {
  const x = fixture();
  const { garmin } = fakeGarmin();
  const bob = x.users[1];
  await expect(bindGarminAccount(x.db, bob, garmin)).rejects.toThrow("already bound");
  garmin.profile.get = async () => ({ profileId: 102 });
  await bindGarminAccount(x.db, bob, garmin);
  await bindGarminAccount(x.db, bob, garmin);
  garmin.profile.get = async () => ({ profileId: 103 });
  await expect(bindGarminAccount(x.db, bob, garmin)).rejects.toThrow("already bound");
  expect(x.sqlite.query("SELECT external_id FROM identities WHERE user_id='bob'").all()).toEqual([{ external_id: "102" }]);
});

test("a partial first window must be retried even after a newer successful import", async () => {
  const x = fixture();
  const source = fakeGarmin();
  source.data.activities.push({ activityId: 999 });
  const request = { db: x.db, user: x.users[0], garmin: source.garmin };
  const partial = await runGarminSync({ ...request, range, now: new Date("2026-10-20T20:00:00Z") });
  expect(partial.outcomes.activities).toBe("partial");
  expect(getCompletedActivities(x.db, "alice", range)).toHaveLength(1);
  source.data.activities.length = 0;
  const later = { startDate: "2026-10-21", endDate: "2026-10-24" };
  await runGarminSync({ ...request, range: later, now: new Date("2026-10-24T20:00:00Z") });
  expect(getIncrementalRange(x.db, "alice", later.endDate, 1, 0).startDate).toBe(range.startDate);
  expect(getSyncFreshness(x.db, "alice", "garmin", "activities", { ...later, startDate: range.startDate })).toEqual({
    status: "empty", covered: false, lastAttemptAt: "2026-10-24T20:00:00.000Z", latestWindow: later, uncovered: [range],
  });
  expect(getSyncFreshness(x.db, "bob", "garmin", "activities", later).uncovered).toEqual([later]);
});

test("a legacy end date is not accepted as historical coverage", () => {
  const x = fixture();
  x.db.insert(syncState).values({ userId: "alice", provider: "garmin", dataset: "activities",
    lastSuccessfulEnd: "2026-09-01", lastAttemptAt: "2026-09-01T21:00:00.000Z", status: "complete" }).run();
  expect(getIncrementalRange(x.db, "alice", "2026-10-24", 7, 2).startDate).toBe("2026-10-18");
  expect(getSyncFreshness(x.db, "alice", "garmin", "activities", range)).toMatchObject({ status: "unattempted", covered: false, uncovered: [range] });
});

test("a later backfill cannot move the continuous cursor past an unattempted gap", async () => {
  const x = fixture();
  const source = fakeGarmin({ activities: [], restingHeartRate: [], hrv: {}, sleep: [], weight: {} });
  const request = { db: x.db, user: x.users[0], garmin: source.garmin };
  await runGarminSync({ ...request, range });
  await runGarminSync({ ...request, range: { startDate: "2026-10-25", endDate: "2026-10-30" } });
  expect(x.db.select().from(syncState).where(eq(syncState.dataset, "activities")).get()?.lastSuccessfulEnd).toBe("2026-10-20");
  const report = await runGarminIncrementalSync({ ...request, today: "2026-10-30", lookbackDays: 1, overlapDays: 0 });
  expect(report.range.startDate).toBe("2026-10-21");
  expect(x.db.select().from(syncState).where(eq(syncState.dataset, "activities")).get()?.lastSuccessfulEnd).toBe("2026-10-30");
});

test("empty, failed, and never-issued dataset requests have distinct outcomes", async () => {
  const x = fixture();
  const source = fakeGarmin({ activities: [] });
  source.garmin.wellness.restingHeartRate = async () => { throw new Error("unavailable"); };
  const report = await runGarminSync({ db: x.db, user: x.users[0], garmin: source.garmin, range });
  expect(report.outcomes).toMatchObject({ activities: "empty", resting_heart_rate: "failed", hrv_rmssd: "unattempted" });
  expect(x.db.select().from(syncState).where(eq(syncState.dataset, "hrv_rmssd")).get()?.status).toBe("unattempted");
  expect(report.datasets.hrv_rmssd.failed).toBe(0);
  expect(getSyncFreshness(x.db, "alice", "garmin", "hrv_rmssd", range)).toMatchObject({
    status: "unattempted", covered: false, lastAttemptAt: null, latestWindow: range, uncovered: [range],
  });
});

test("incremental sync overlaps the oldest dataset cursor", async () => {
  const x = fixture();
  const source = fakeGarmin();
  await runGarminSync({ db: x.db, user: x.users[0], garmin: source.garmin, range });
  source.calls.length = 0;
  const report = await runGarminIncrementalSync({
    db: x.db, user: x.users[0], garmin: source.garmin,
    today: "2026-10-24", lookbackDays: 7,
  });

  expect(report.range).toEqual({ startDate: "2026-10-18", endDate: "2026-10-24" });
  expect(source.calls[0]).toBe("activities:2026-10-18:2026-10-24");
});

test("incremental sync chunks a long uncovered range before requesting the provider", async () => {
  const x = fixture();
  const source = fakeGarmin();
  const report = await runGarminIncrementalSync({
    db: x.db, user: x.users[0], garmin: source.garmin,
    today: "2026-10-24", lookbackDays: 200, overlapDays: 0,
  });
  const calls = source.calls.filter(call => call.startsWith("activities:"));
  expect(calls.length).toBeGreaterThan(1);
  for (const call of calls) {
    const [, startDate, endDate] = call.split(":");
    const days = Temporal.PlainDate.from(startDate).until(Temporal.PlainDate.from(endDate)).days + 1;
    expect(days).toBeLessThanOrEqual(90);
  }
  expect(report.range).toEqual({ startDate: "2026-04-08", endDate: "2026-10-24" });
});

test("an endpoint error stops later requests and does not leak the error body", async () => {
  const x = fixture();
  const source = fakeGarmin();
  source.garmin.wellness.hrvRange = async () => { throw new Error("token-value and full response payload"); };
  const report = await runGarminSync({ db: x.db, user: x.users[0], garmin: source.garmin, range });

  expect(report.datasets.hrv_rmssd?.failed).toBe(1);
  expect(report.outcomes.sleep_duration).toBe("unattempted");
  expect(report.datasets.sleep_duration.failed).toBe(0);
  expect(source.calls.some(call => call.startsWith("sleep:"))).toBe(false);
  expect(report.stop).toBeUndefined();
  expect(JSON.stringify(report)).not.toContain("token-value");
  expect(JSON.stringify(report)).not.toContain("full response payload");
});

test("terminal authentication errors stop the account and expose only a typed stop", async () => {
  const x = fixture();
  const source = fakeGarmin();
  source.garmin.wellness.hrvRange = async () => { throw new GarminAuthError("provider secret and token-value"); };
  const report = await runGarminSync({ db: x.db, user: x.users[0], garmin: source.garmin, range, now: new Date("2026-10-20T20:00:00Z") });

  expect(report.stop).toEqual({ kind: "auth", message: expect.any(String), retryAfter: null });
  expect(report.outcomes.sleep_duration).toBe("unattempted");
  expect(source.calls.some(call => call.startsWith("sleep:"))).toBe(false);
  expect(readProviderState(x.db, "alice", "sso")).toMatchObject({ outcome: "auth", cooldownUntil: null });
  expect(JSON.stringify(report)).not.toContain("provider secret");
  expect(JSON.stringify(report)).not.toContain("token-value");
});


test("dry-run binding failures do not persist provider state", async () => {
  const x = fixture();
  const { garmin, calls } = fakeGarmin();
  garmin.profile.get = async () => ({ profileId: 999 });
  const error: unknown = await runGarminSync({ db: x.db, user: x.users[0], garmin, range, dryRun: true })
    .catch((failure: unknown) => failure);
  expect(error).toBeInstanceOf(Error);
  expect(readProviderState(x.db, "alice", "sso")).toBeUndefined();
  expect(calls).toEqual([]);
});
