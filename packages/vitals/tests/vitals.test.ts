import { afterEach, expect, test } from "bun:test";
import { migrateDatabase, openStorage, addAthlete, type StorageConnection } from "@footon/storage";
import {
  deleteManualObservation,
  getLatestObservation,
  getObservations,
  observationInputSchema,
  recordObservation,
  summarizeVitals,
  upsertImportedObservation,
  updateManualObservation,
} from "../src/index";

const connections: StorageConnection[] = [];
afterEach(() => { for (const connection of connections.splice(0)) connection.close(); });

function fixture() {
  const storage = openStorage(":memory:");
  migrateDatabase(storage.db);
  connections.push(storage);
  for (const user of [
    { id: "alice", name: "Alice", timezone: "America/Los_Angeles" },
    { id: "bob", name: "Bob", timezone: "UTC" },
  ]) addAthlete(storage.db, user);
  return { db: storage.db, sqlite: storage.sqlite };
}

test("observation validation enforces supported metrics, canonical units, and ranges", () => {
  expect(observationInputSchema.safeParse({ metric: "body_weight", value: 68, unit: "kg" }).success).toBe(true);
  expect(observationInputSchema.safeParse({ metric: "body_weight", value: 68, unit: "lb" }).success).toBe(false);
  expect(observationInputSchema.safeParse({ metric: "unsupported", value: 1, unit: "x" }).success).toBe(false);
  expect(observationInputSchema.safeParse({ metric: "fatigue", value: 0, unit: "score_0_10" }).success).toBe(true);
  expect(observationInputSchema.safeParse({ metric: "fatigue", value: 11, unit: "score_0_10" }).success).toBe(false);
  expect(observationInputSchema.safeParse({ metric: "body_weight", value: 0, unit: "kg" }).success).toBe(false);
});

test("recording normalizes UTC time, derives local date across DST, and deduplicates imported keys", () => {
  const { db, sqlite } = fixture();
  const before = recordObservation(db, "alice", "America/Los_Angeles", {
    metric: "body_weight", value: 68, unit: "kg", observedAt: "2026-03-08T07:30:00Z", source: "garmin", sourceKey: "weight-1",
  });
  const after = recordObservation(db, "alice", "America/Los_Angeles", {
    metric: "body_weight", value: 67.8, unit: "kg", observedAt: "2026-03-08T08:30:00Z", source: "garmin", sourceKey: "weight-2",
  });
  const duplicate = recordObservation(db, "alice", "America/Los_Angeles", {
    metric: "body_weight", value: 68, unit: "kg", observedAt: "2026-03-08T07:30:00Z", source: "garmin", sourceKey: "weight-1",
  });
  expect(before).toMatchObject({ observedAt: "2026-03-08T07:30:00.000Z", localDate: "2026-03-07", timezone: "America/Los_Angeles" });
  expect(after.localDate).toBe("2026-03-08");
  expect(duplicate.id).toBe(before.id);
  expect(sqlite.query("SELECT count(*) AS count FROM vitals_observations").get()).toEqual({ count: 2 });
});

test("zero remains a measurement while absent observations and other users stay separate", () => {
  const { db } = fixture();
  const zero = recordObservation(db, "alice", "America/Los_Angeles", { metric: "fatigue", value: 0, unit: "score_0_10" });
  expect(getLatestObservation(db, "alice", "fatigue")?.value).toBe(0);
  expect(getLatestObservation(db, "bob", "fatigue")).toBeUndefined();
  expect(getObservations(db, "bob", { startDate: zero.localDate, endDate: zero.localDate })).toEqual([]);
  expect(summarizeVitals(db, "alice", { startDate: zero.localDate, endDate: zero.localDate }).metrics.fatigue).toMatchObject({ sampleCount: 1, mean: 0, status: "insufficient_data" });
  expect(summarizeVitals(db, "bob", { startDate: zero.localDate, endDate: zero.localDate }).metrics.fatigue).toMatchObject({ sampleCount: 0, mean: null, status: "insufficient_data" });
});

test("imported observations update provider revisions and leave manual entries untouched", () => {
  const { db, sqlite } = fixture();
  const input = {
    metric: "resting_heart_rate" as const,
    value: 52,
    unit: "bpm" as const,
    observedAt: "2026-10-20T12:00:00Z",
    source: "garmin",
    sourceKey: "rhr:2026-10-20",
  };
  const first = upsertImportedObservation(db, "alice", "America/Los_Angeles", input);
  sqlite.query("UPDATE vitals_observations SET note = ? WHERE id = ?").run("Personal note", first.record.id);
  const repeated = upsertImportedObservation(db, "alice", "America/Los_Angeles", input);
  const revised = upsertImportedObservation(db, "alice", "America/Los_Angeles", {
    ...input,
    value: 50,
    observedAt: "2026-10-20T13:00:00Z",
  });
  const manual = recordObservation(db, "alice", "America/Los_Angeles", {
    metric: "resting_heart_rate", value: 55, unit: "bpm", observedAt: "2026-10-20T14:00:00Z",
  });

  expect(first.status).toBe("imported");
  expect(repeated.status).toBe("unchanged");
  expect(revised.status).toBe("updated");
  expect(revised.record.id).toBe(first.record.id);
  expect(revised.record).toMatchObject({ value: 50, observedAt: "2026-10-20T13:00:00.000Z", note: "Personal note" });
  expect(getObservations(db, "alice", { startDate: "2026-10-20", endDate: "2026-10-20" })).toHaveLength(2);
  expect(manual.source).toBe("manual");
  expect(() => upsertImportedObservation(db, "alice", "UTC", { ...input, source: "manual" })).toThrow();
  expect(() => upsertImportedObservation(db, "alice", "UTC", { ...input, sourceKey: undefined })).toThrow();
});

test("reimporting an observation preserves the original event timezone", () => {
  const { db } = fixture();
  const input = {
    metric: "resting_heart_rate" as const, value: 52, unit: "bpm" as const,
    observedAt: "2026-10-05T01:00:00Z", source: "garmin", sourceKey: "rhr:boundary",
  };
  const first = upsertImportedObservation(db, "alice", "UTC", input);
  const movedProfile = upsertImportedObservation(db, "alice", "America/Los_Angeles", input);
  expect(first.record).toMatchObject({ localDate: "2026-10-05", timezone: "UTC" });
  expect(movedProfile).toMatchObject({ status: "unchanged", record: { localDate: "2026-10-05", timezone: "UTC" } });
});

test("latest observation can be restricted to an imported source", () => {
  const { db } = fixture();
  upsertImportedObservation(db, "alice", "UTC", {
    metric: "training_readiness", value: 42, unit: "score_0_100", observedAt: "2026-10-20T12:00:00Z", source: "garmin", sourceKey: "garmin:readiness:2026-10-20",
  });
  recordObservation(db, "alice", "UTC", { metric: "training_readiness", value: 80, unit: "score_0_100", observedAt: "2026-10-21T12:00:00Z" });
  expect(getLatestObservation(db, "alice", "training_readiness")?.value).toBe(80);
  expect(getLatestObservation(db, "alice", "training_readiness", "garmin")?.value).toBe(42);
});

test("vitals summary uses one reading per day and keeps sources separate", () => {
  const { db } = fixture();
  recordObservation(db, "alice", "UTC", { metric: "body_weight", value: 70, unit: "kg", observedAt: "2026-10-20T08:00:00Z" });
  recordObservation(db, "alice", "UTC", { metric: "body_weight", value: 72, unit: "kg", observedAt: "2026-10-20T20:00:00Z" });
  upsertImportedObservation(db, "alice", "UTC", {
    metric: "body_weight", value: 65, unit: "kg", observedAt: "2026-10-21T12:00:00Z", source: "garmin", sourceKey: "weight-day-2",
  });
  const summary = summarizeVitals(db, "alice", { startDate: "2026-10-20", endDate: "2026-10-21" }).metrics.body_weight;
  expect(summary).toMatchObject({ source: "garmin", sampleCount: 1, mean: 65, first: 65, latest: 65 });
  expect(summary.series.map(series => [series.source, series.sampleCount, series.mean])).toEqual([["garmin", 1, 65], ["manual", 1, 72]]);
});

test("only the owning user can update or delete manually entered observations", () => {
  const { db } = fixture();
  const manual = recordObservation(db, "alice", "America/Los_Angeles", { metric: "resting_heart_rate", value: 52, unit: "bpm" });
  const imported = recordObservation(db, "alice", "America/Los_Angeles", { metric: "resting_heart_rate", value: 50, unit: "bpm", source: "garmin", sourceKey: "rhr-1" });
  expect(updateManualObservation(db, "alice", manual.id, { value: 54 }).value).toBe(54);
  expect(() => updateManualObservation(db, "bob", manual.id, { value: 60 })).toThrow();
  expect(() => updateManualObservation(db, "alice", imported.id, { value: 49 })).toThrow();
  expect(deleteManualObservation(db, "bob", manual.id)).toBe(false);
  expect(deleteManualObservation(db, "alice", manual.id)).toBe(true);
  expect(getLatestObservation(db, "alice", "resting_heart_rate")?.value).toBe(50);
});

test("date-range reads and summaries report deterministic per-metric trends", () => {
  const { db } = fixture();
  recordObservation(db, "alice", "America/Los_Angeles", { metric: "body_weight", value: 70, unit: "kg", observedAt: "2026-10-01T15:00:00Z" });
  recordObservation(db, "alice", "America/Los_Angeles", { metric: "body_weight", value: 69, unit: "kg", observedAt: "2026-10-08T15:00:00Z" });
  recordObservation(db, "alice", "America/Los_Angeles", { metric: "sleep_duration", value: 420, unit: "minutes", observedAt: "2026-10-08T15:00:00Z" });
  const range = { startDate: "2026-10-02", endDate: "2026-10-08" };
  expect(getObservations(db, "alice", range).map(row => row.metric)).toEqual(["body_weight", "sleep_duration"]);
  const summary = summarizeVitals(db, "alice", range);
  expect(summary.metrics.body_weight).toMatchObject({ sampleCount: 1, mean: 69, first: 69, latest: 69, change: null, status: "insufficient_data" });
  expect(summary.metrics.sleep_duration).toMatchObject({ sampleCount: 1, mean: 420, status: "insufficient_data" });
  expect(summarizeVitals(db, "alice", { startDate: "2026-10-01", endDate: "2026-10-08" }).metrics.body_weight)
    .toMatchObject({ sampleCount: 2, mean: 69.5, first: 70, latest: 69, change: -1, status: "sufficient_data" });
});

test("invalid timezones and malformed observation timestamps are rejected without writing", () => {
  const { db, sqlite } = fixture();
  expect(() => recordObservation(db, "alice", "Not/A_Timezone", { metric: "fatigue", value: 3, unit: "score_0_10" })).toThrow();
  expect(() => recordObservation(db, "alice", "UTC", { metric: "fatigue", value: 3, unit: "score_0_10", observedAt: "yesterday" })).toThrow();
  expect(() => recordObservation(db, "alice", "UTC", { metric: "fatigue", value: 3, unit: "score_0_10", observedAt: "2026-10-20T15:00:00" })).toThrow();
  expect(sqlite.query("SELECT count(*) AS count FROM vitals_observations").get()).toEqual({ count: 0 });
});

test("Garmin VO2 max and training readiness use dedicated units and ranges", () => {
  const x = fixture();
  const observedAt = "2026-11-29T18:00:00.000Z";
  const vo2 = upsertImportedObservation(x.db, "alice", "America/Los_Angeles", {
    metric: "vo2max", value: 65.6, unit: "ml/kg/min", observedAt, source: "garmin", sourceKey: "garmin:vo2max:2026-11-29",
  });
  expect(vo2.status).toBe("imported");
  expect(vo2.record).toMatchObject({ metric: "vo2max", unit: "ml/kg/min", value: 65.6 });
  const readiness = upsertImportedObservation(x.db, "alice", "America/Los_Angeles", {
    metric: "training_readiness", value: 42, unit: "score_0_100", observedAt, source: "garmin", sourceKey: "garmin:readiness:2026-11-29",
  });
  expect(readiness.record).toMatchObject({ metric: "training_readiness", unit: "score_0_100", value: 42 });
  expect(observationInputSchema.safeParse({ metric: "vo2max", value: 150, unit: "ml/kg/min" }).success).toBe(false);
  expect(observationInputSchema.safeParse({ metric: "training_readiness", value: 101, unit: "score_0_100" }).success).toBe(false);
  expect(observationInputSchema.safeParse({ metric: "vo2max", value: 60, unit: "score_0_100" }).success).toBe(false);

  const summary = summarizeVitals(x.db, "alice", { startDate: "2026-11-01", endDate: "2026-11-30" });
  expect(summary.metrics.vo2max).toMatchObject({ unit: "ml/kg/min", sampleCount: 1, latest: 65.6 });
  expect(summary.metrics.training_readiness).toMatchObject({ unit: "score_0_100", sampleCount: 1, latest: 42 });
  expect(getLatestObservation(x.db, "alice", "vo2max")?.value).toBe(65.6);
  expect(getLatestObservation(x.db, "bob", "vo2max")).toBeUndefined();
});
