import { afterAll, afterEach, expect, test } from "bun:test";
import { addAthlete, migrateDatabase, openStorage, type FootonDb, type StorageConnection } from "@footon/storage";
import { recordCompletedActivity } from "@footon/blocks";
import { recordObservation } from "@footon/vitals";
import { getTrainingTrends, analyzeWorkout, findSimilarWorkouts, compareWorkouts } from "../src/index";

const originalFetch = globalThis.fetch;
const noFetch = (() => { throw new Error("analytics must not fetch"); }) as unknown as typeof fetch;
globalThis.fetch = noFetch;
afterAll(() => { globalThis.fetch = originalFetch; });

const connections: StorageConnection[] = [];
afterEach(() => { for (const connection of connections.splice(0)) connection.close(); });
function fixture() {
  const storage = openStorage(":memory:"); connections.push(storage); migrateDatabase(storage.db);
  const alex = addAthlete(storage.db, { id: "alex", name: "Alex", timezone: "UTC" });
  const bob = addAthlete(storage.db, { id: "bob", name: "Bob", timezone: "UTC" });
  const now = new Date("2026-10-21T12:00:00.000Z");
  let snapshots = 0, nowCalls = 0;
  const snapshotResults: unknown[] = [];
  const originalTransaction = storage.db.transaction.bind(storage.db);
  storage.db.transaction = ((...args: Parameters<FootonDb["transaction"]>) => {
    snapshots++;
    const callback = args[0];
    const wrapped = ((...callbackArgs: Parameters<typeof callback>) => {
      const result = callback(...callbackArgs);
      snapshotResults.push(result);
      return result;
    }) as typeof callback;
    return originalTransaction(...[wrapped, ...args.slice(1)] as Parameters<FootonDb["transaction"]>);
  }) as FootonDb["transaction"];
  const db = storage.db;
  return { storage, alex, bob, db, now, ctx: { db, home: "/disposable", now: () => { nowCalls++; return now; } }, counts: () => ({ snapshots, nowCalls }), snapshotResults };
}
function run(db: FootonDb, athlete: string, date: string, options: { distance?: number; source?: string; type?: "run" | "bike" } = {}) {
  return recordCompletedActivity(db, athlete, "UTC", {
    activityType: options.type ?? "run", startedAt: date + "T06:00:00.000Z", durationSeconds: 1800,
    movingDurationSeconds: 1500, distanceMeters: options.distance ?? 5000, elevationGainMeters: 50,
    averageHeartRateBpm: 140, source: options.source ?? "manual", note: "private note", sourceKey: undefined,
  });
}

test("trends use one local snapshot, one clock read, athlete-scoped runs and successful query coverage", () => {
  const x = fixture();
  run(x.db, "alex", "2026-09-30"); run(x.db, "alex", "2026-10-01"); run(x.db, "bob", "2026-10-02");
  for (let i = 0; i < 14; i++) {
    const day = Temporal.PlainDate.from("2026-09-04").add({ days: i * 2 }).toString();
    recordObservation(x.db, "alex", "UTC", { metric: "resting_heart_rate", value: 50 + i, unit: "bpm", observedAt: day + "T12:00:00.000Z" });
  }
  for (let i = 0; i < 3; i++) {
    const day = Temporal.PlainDate.from("2026-10-02").add({ days: i * 2 }).toString();
    recordObservation(x.db, "alex", "UTC", { metric: "resting_heart_rate", value: 60 + i, unit: "bpm", observedAt: day + "T12:00:00.000Z" });
  }
  x.storage.sqlite.query(`INSERT INTO sync_attempts (user_id,provider,dataset,start_date,end_date,attempted_at,status) VALUES
    ('alex','garmin','activities','2026-10-01','2026-10-04','2026-10-05T00:00:00Z','complete'),
    ('alex','garmin','activities','2026-10-03','2026-10-06','2026-10-07T00:00:00Z','empty'),
    ('alex','garmin','activities','2026-10-07','2026-10-08','2026-10-09T00:00:00Z','failed'),
    ('bob','garmin','activities','2026-10-01','2026-10-08','2026-10-09T00:00:00Z','complete')`).run();
  const originalFetch = globalThis.fetch; globalThis.fetch = noFetch;
  try {
    const result = getTrainingTrends(x.ctx, x.alex, { startDate: "2026-10-01", endDate: "2026-10-08", bucket: "week" });
    expect(result).toMatchObject({ schemaVersion: 1, range: { startDate: "2026-10-01", endDate: "2026-10-08", timezone: "UTC", incomplete: false } });
    expect(result.buckets.map(row => row.runs)).toEqual([1, 0]);
    expect(result.buckets[0]?.coverage).toMatchObject({ queriedDays: 4, calendarDays: 4, complete: true });
    expect(result.rolling[0]).toMatchObject({ date: "2026-10-04", days7: { runs: 2 }, coverage: { days7: { queriedDays: 4, calendarDays: 7, complete: false } } });
    expect(result.vitals[0]).toMatchObject({ metric: "resting_heart_rate", status: "available", source: "manual", baseline: { sampleDays: 14 }, recent: { sampleDays: 3 } });
    expect(JSON.stringify(result)).not.toContain("private note");
    expect(x.counts()).toEqual({ snapshots: 1, nowCalls: 1 });
  } finally { globalThis.fetch = originalFetch; }
});

test("trend defaults cover 28 dates, explicit today is incomplete, and future or partial ranges reject", () => {
  const x = fixture();
  expect(getTrainingTrends(x.ctx, x.alex).range).toMatchObject({ startDate: "2026-09-23", endDate: "2026-10-20", incomplete: false });
  expect(getTrainingTrends(x.ctx, x.alex, { startDate: "2026-10-21", endDate: "2026-10-21" }).range.incomplete).toBe(true);
  expect(() => getTrainingTrends(x.ctx, x.alex, { startDate: "2026-10-01" })).toThrow("Provide both startDate and endDate");
  expect(() => getTrainingTrends(x.ctx, x.alex, { startDate: "2026-10-01", endDate: "2026-10-22" })).toThrow("endDate must not be in the future");
  expect(() => getTrainingTrends(x.ctx, x.alex, { startDate: "10/01/2026", endDate: "2026-10-20" })).toThrow();
});

test("workout analysis isolates athletes, hides note/source key, and missing equals foreign", () => {
  const x = fixture();
  const owned = run(x.db, "alex", "2026-10-20"); const foreign = run(x.db, "bob", "2026-10-20");
  const unsupported = run(x.db, "alex", "2026-10-19", { type: "bike" });
  const before = x.storage.sqlite.query("SELECT COUNT(*) AS count FROM completed_activities").get() as { count: number };
  const result = analyzeWorkout(x.ctx, x.alex, { activityId: owned.id });
  expect(result).toMatchObject({ schemaVersion: 1, status: "available", activity: { id: owned.id, localDate: "2026-10-20" }, detailQuality: { laps: "missing", heartRateZones: "missing", powerZones: "missing" }, structure: { label: "unknown", reason: "missing_laps" }, intensity: { heartRate: { schemes: [] }, power: { schemes: [] } } });
  expect(JSON.stringify(result)).not.toContain("private note");
  expect(analyzeWorkout(x.ctx, x.alex, { activityId: foreign.id })).toBeNull();
  expect(analyzeWorkout(x.ctx, x.alex, { activityId: "missing-id" })).toBeNull();
  expect(analyzeWorkout(x.ctx, x.alex, { activityId: unsupported.id })).toMatchObject({ status: "unsupported", reason: "unsupported_activity_type" });
  const latest = analyzeWorkout(x.ctx, x.alex);
  expect(latest).toMatchObject({ status: "available", activity: { id: owned.id } });
  expect(x.storage.sqlite.query("SELECT COUNT(*) AS count FROM completed_activities").get()).toEqual(before);
});

test("similar and compare share scoped workout lookup and return null for missing or foreign IDs", () => {
  const x = fixture();
  const target = run(x.db, "alex", "2026-10-20"); const reference = run(x.db, "alex", "2026-10-15");
  const foreign = run(x.db, "bob", "2026-10-15");
  const similar = findSimilarWorkouts(x.ctx, x.alex, { activityId: target.id });
  expect(similar).toMatchObject({ schemaVersion: 1, status: "available", candidateCount: 1, matches: [{ activity: { id: reference.id } }] });
  expect(x.snapshotResults.at(-1)).toHaveProperty("history");
  expect(x.snapshotResults.at(-1)).not.toHaveProperty("ranked");
  expect(compareWorkouts(x.ctx, x.alex, { activityId: target.id, againstId: reference.id })).toMatchObject({ schemaVersion: 1, target: { id: target.id }, reference: { id: reference.id } });
  expect(compareWorkouts(x.ctx, x.alex, { activityId: target.id, againstId: foreign.id })).toBeNull();
  expect(compareWorkouts(x.ctx, x.alex, { activityId: target.id, againstId: "missing-id" })).toBeNull();
});
