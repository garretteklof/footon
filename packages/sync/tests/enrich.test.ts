import { afterEach, expect, test } from "bun:test";
import { getActivityDetail, upsertImportedActivity } from "@footon/blocks";
import { GarminAuthError, GarminRateLimitError } from "@footon/garmin";
import { addAthlete, migrateDatabase, openStorage, type StorageConnection } from "@footon/storage";
import { getObservations } from "@footon/vitals";
import {
  enrichGarminActivities,
  normalizeActivityDetail,
  syncGarminMetrics,
  type GarminEnrichClient,
  type GarminMetricsClient,
} from "../src/index";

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
  const activity = (id: number, startedAt: string) => upsertImportedActivity(storage.db, "alice", "America/Los_Angeles", {
    activityType: "run", startedAt, durationSeconds: 1800, distanceMeters: 5000,
    source: "garmin", sourceKey: `garmin:activity:${id}`,
  }).record;
  return { db: storage.db, sqlite: storage.sqlite, users, activity };
}

function fakeEnrich(options: { rateLimitOnce?: boolean; alwaysLimited?: boolean; retryAfterSeconds?: number } = {}) {
  const calls: string[] = [];
  let limited = options.rateLimitOnce ? 1 : 0;
  const garmin: GarminEnrichClient = {
    profile: {
      get: async () => ({ profileId: 101 }),
      measurementSystem: async () => "statute_us",
    },
    activities: {
      splits: async id => {
        calls.push(`splits:${id}`);
        if (options.alwaysLimited) throw new GarminRateLimitError("rate limited", options.retryAfterSeconds ?? 30);
        if (limited > 0) { limited--; throw new GarminRateLimitError("rate limited", 0); }
        return { lapDTOs: [
          { distance: 1609.34, duration: 480.5, movingDuration: 470.2, averageHR: 140, maxHR: 165, elevationGain: 12.4, calories: 90.4, averageRunCadence: 160.2, averagePower: 240, maxPower: 300 },
          { distance: 1200, duration: 360.2, averageHR: 138 },
        ] };
      },
      heartRateInTimezones: async id => {
        calls.push(`hr:${id}`);
        return [{ zoneNumber: 1, secsInZone: 600.4, zoneLowBoundary: 107 }] as never;
      },
      powerInTimezones: async id => {
        calls.push(`power:${id}`);
        return [{ zoneNumber: 2, secsInZone: 300, zoneLowBoundary: 283 }] as never;
      },
      weather: async id => {
        calls.push(`weather:${id}`);
        return {
          temp: 45, apparentTemp: 38, relativeHumidity: 93, windSpeed: 13, windDirectionCompassPoint: "n",
          weatherTypeDTO: { desc: "Cloudy" }, weatherStationDTO: { name: "KMDW" },
        };
      },
    },
  };
  return { garmin, calls };
}

test("enriches enriched-free activities once with laps, zones, and metric weather", async () => {
  const x = fixture();
  const newest = x.activity(202, "2026-11-29T15:00:00Z");
  x.activity(201, "2026-11-20T15:00:00Z");
  const source = fakeEnrich();
  const progress: string[] = [];
  const report = await enrichGarminActivities({
    db: x.db, user: x.users[0], garmin: source.garmin, limit: 1, paceMs: 0, onProgress: message => progress.push(message),
  });

  expect(report).toMatchObject({ requested: 1, enriched: 1, failed: 0, deferred: 0, status: "partial" });
  expect(report.remaining).toBe(1);
  expect(source.calls.sort()).toEqual(["hr:202", "power:202", "splits:202", "weather:202"]);
  expect(progress[0]).toContain("2026-11-29");

  const detail = getActivityDetail(x.db, "alice", newest.id);
  expect(detail?.laps).toHaveLength(2);
  expect(detail?.laps[0]).toMatchObject({ index: 1, distanceMeters: 1609.34, durationSeconds: 481, movingDurationSeconds: 470, averageHeartRateBpm: 140, calories: 90 });
  expect(detail?.laps[1]).toMatchObject({ index: 2, distanceMeters: 1200, durationSeconds: 360 });
  expect(detail?.zones.heartRate).toEqual([{ zone: 1, seconds: 600, lowBoundary: 107 }]);
  expect(detail?.zones.power).toEqual([{ zone: 2, seconds: 300, lowBoundary: 283 }]);
  expect(detail?.weather).toMatchObject({ temperatureC: 7.2, apparentTemperatureC: 3.3, humidityPercent: 93, windSpeedKph: 20.9, windDirection: "n", condition: "Cloudy", station: "KMDW" });

  const again = await enrichGarminActivities({ db: x.db, user: x.users[0], garmin: source.garmin, limit: 1, paceMs: 0 });
  expect(again).toMatchObject({ requested: 1, enriched: 1, remaining: 0, status: "complete" });
  const third = await enrichGarminActivities({ db: x.db, user: x.users[0], garmin: source.garmin, paceMs: 0 });
  expect(third).toMatchObject({ requested: 0, enriched: 0, remaining: 0, status: "complete" });
});

test("enrichment keeps failures queued and retries rate limits", async () => {
  const x = fixture();
  const activity = x.activity(301, "2026-11-29T15:00:00Z");
  const waits: number[] = [];
  const source = fakeEnrich({ rateLimitOnce: true });
  const report = await enrichGarminActivities({ db: x.db, user: x.users[0], garmin: source.garmin, paceMs: 0, wait: async ms => { waits.push(ms); } });
  expect(waits).toEqual([0]);
  expect(report).toMatchObject({ enriched: 1, failed: 0, remaining: 0 });
  expect(getActivityDetail(x.db, "alice", activity.id)?.laps).toHaveLength(2);

  const broken: GarminEnrichClient = { ...source.garmin, activities: { ...source.garmin.activities, splits: async () => { throw new Error("boom"); } } };
  const other = x.activity(302, "2026-11-28T15:00:00Z");
  const failed = await enrichGarminActivities({ db: x.db, user: x.users[0], garmin: broken, paceMs: 0 });
  expect(failed).toMatchObject({ requested: 1, enriched: 0, failed: 1, remaining: 1 });
  expect(failed.issues[0]).toMatchObject({ activityId: other.id });
  expect(getActivityDetail(x.db, "alice", other.id)).toBeUndefined();
});

test("paces requests one at a time instead of firing them in parallel", async () => {
  const x = fixture();
  x.activity(401, "2026-11-29T15:00:00Z");
  x.activity(402, "2026-11-28T15:00:00Z");
  const source = fakeEnrich();
  const waits: number[] = [];
  await enrichGarminActivities({ db: x.db, user: x.users[0], garmin: source.garmin, limit: 2, paceMs: 150, wait: async ms => { waits.push(ms); } });
  expect(source.calls).toEqual(["splits:401", "hr:401", "power:401", "weather:401", "splits:402", "hr:402", "power:402", "weather:402"]);
  expect(waits.filter(ms => ms === 150)).toHaveLength(8);
});

test("a sustained throttle suspends the batch and defers the backlog", async () => {
  const x = fixture();
  x.activity(501, "2026-11-29T15:00:00Z");
  x.activity(502, "2026-11-28T15:00:00Z");
  const source = fakeEnrich({ alwaysLimited: true });
  const now = new Date("2026-11-30T12:00:00Z");
  const waits: number[] = [];
  const report = await enrichGarminActivities({ db: x.db, user: x.users[0], garmin: source.garmin, paceMs: 0, now, wait: async ms => { waits.push(ms); } });

  expect(report).toMatchObject({ enriched: 0, failed: 0, deferred: 2, remaining: 2, status: "failed" });
  expect(report.deferredUntil).toBe("2026-11-30T12:01:00.000Z");
  expect(waits).toEqual([30_000, 30_000, 30_000]);
  expect(source.calls).toEqual(["splits:501", "splits:501", "splits:501", "splits:501"]);

  const state = x.sqlite.query("SELECT status, deferred_until FROM sync_state WHERE dataset = 'activity_detail'").all() as { status: string; deferred_until: string }[];
  expect(state).toEqual([{ status: "failed", deferred_until: "2026-11-30T12:01:00.000Z" }]);

  // Inside the cooldown the next run makes no provider request at all.
  source.calls.length = 0;
  const cooled = await enrichGarminActivities({ db: x.db, user: x.users[0], garmin: source.garmin, paceMs: 0, now: new Date("2026-11-30T12:00:30Z") });
  expect(cooled).toMatchObject({ requested: 0, enriched: 0, deferred: 2, remaining: 2, status: "deferred" });
  expect(source.calls).toEqual([]);

  // After the cooldown work resumes where it stopped.
  const resumed = await enrichGarminActivities({ db: x.db, user: x.users[0], garmin: fakeEnrich().garmin, paceMs: 0, now: new Date("2026-11-30T12:02:00Z") });
  expect(resumed).toMatchObject({ enriched: 2, remaining: 0, status: "complete" });
});

test("honors a provider Retry-After longer than the local fallback window", async () => {
  const x = fixture();
  x.activity(550, "2026-11-29T15:00:00Z");
  const source = fakeEnrich({ alwaysLimited: true, retryAfterSeconds: 7200 });
  const now = new Date("2026-11-30T12:00:00Z");
  const waits: number[] = [];

  const report = await enrichGarminActivities({ db: x.db, user: x.users[0], garmin: source.garmin, paceMs: 0, now, wait: async ms => { waits.push(ms); } });

  expect(report.deferredUntil).toBe("2026-11-30T14:00:00.000Z");
  expect(waits).toEqual([]);
  expect(x.sqlite.query("SELECT deferred_until FROM sync_state WHERE dataset = 'activity_detail'").get())
    .toEqual({ deferred_until: "2026-11-30T14:00:00.000Z" });
  expect(x.sqlite.query("SELECT deferred_until FROM sync_state WHERE dataset = 'provider:sso'").get())
    .toEqual({ deferred_until: "2026-11-30T14:00:00.000Z" });
});

test("an existing cooldown defers without touching the provider", async () => {
  const x = fixture();
  x.activity(601, "2026-11-29T15:00:00Z");
  x.sqlite.query("INSERT INTO sync_state (user_id, provider, dataset, last_attempt_at, status, deferred_until) VALUES ('alice','garmin','activity_detail','2026-11-30T11:55:00.000Z','failed','2026-11-30T13:00:00.000Z')").run();
  const source = fakeEnrich();
  const report = await enrichGarminActivities({ db: x.db, user: x.users[0], garmin: source.garmin, paceMs: 0, now: new Date("2026-11-30T12:00:00Z") });
  expect(report).toMatchObject({ requested: 0, deferred: 1, remaining: 1, status: "deferred", deferredUntil: "2026-11-30T13:00:00.000Z" });
  expect(source.calls).toEqual([]);
});

test("a settings authentication failure stops enrichment before any activity request", async () => {
  const x = fixture();
  x.activity(701, "2026-11-29T15:00:00Z");
  const source = fakeEnrich();
  source.garmin.profile.measurementSystem = async () => { throw new GarminAuthError("provider secret"); };
  const report = await enrichGarminActivities({ db: x.db, user: x.users[0], garmin: source.garmin, paceMs: 0, now: new Date("2026-11-30T12:00:00Z") });

  expect(report).toMatchObject({ requested: 1, enriched: 0, failed: 0, remaining: 1, status: "failed" });
  expect(report.stop).toMatchObject({ kind: "auth", retryAfter: null });
  expect(source.calls).toEqual([]);
  expect(JSON.stringify(report)).not.toContain("provider secret");
});

test("weather conversion follows the Garmin measurement system", () => {
  const raw = { splits: null, heartRateZones: null, powerZones: null, weather: { temp: 20, windSpeed: 10 } };
  expect(normalizeActivityDetail(raw, "metric").weather).toMatchObject({ temperatureC: 20, windSpeedKph: 10 });
  expect(normalizeActivityDetail(raw, "statute_us").weather).toMatchObject({ temperatureC: -6.7 });
  expect(normalizeActivityDetail(raw, "unknown").weather).toBeNull();
  expect(normalizeActivityDetail({ ...raw, splits: { lapDTOs: [{ distance: "x" }] } }, "metric").laps).toEqual([]);
});

function fakeMetrics(options: { vo2max?: unknown; readiness?: unknown; predictions?: unknown } = {}) {
  const calls: string[] = [];
  const garmin = {
    profile: { get: async () => ({ profileId: 101 }) },
    training: {
      maxMetricsRange: async (start: string, end: string) => {
        calls.push(`vo2max:${start}:${end}`);
        return options.vo2max ?? [{ generic: { calendarDate: "2026-11-29", vo2MaxPreciseValue: 65.6 } }];
      },
      readiness: async (date: string) => {
        calls.push(`readiness:${date}`);
        return options.readiness ?? [{ calendarDate: date, score: 42 }];
      },
      racePredictions: async () => options.predictions ?? { time5K: 929, time10K: 1951 },
    },
  } as unknown as GarminMetricsClient;
  return { garmin, calls };
}

test("imports Garmin VO2 max and training readiness as idempotent observations", async () => {
  const x = fixture();
  const source = fakeMetrics();
  const now = new Date("2026-11-30T12:00:00Z");
  const report = await syncGarminMetrics({ db: x.db, user: x.users[0], garmin: source.garmin, days: 3, now });

  expect(report.range).toEqual({ startDate: "2026-11-28", endDate: "2026-11-30" });
  expect(report.vo2max).toMatchObject({ imported: 1, failed: 0 });
  expect(report.training_readiness).toMatchObject({ imported: 3, failed: 0, queriedDays: 3 });
  expect(report.racePredictions).toMatchObject({ time5K: 929 });
  expect(source.calls).toEqual(["vo2max:2026-11-28:2026-11-30", "readiness:2026-11-28", "readiness:2026-11-29", "readiness:2026-11-30"]);

  const observations = getObservations(x.db, "alice", { startDate: "2026-11-01", endDate: "2026-11-30" });
  expect(observations.find(row => row.metric === "vo2max")).toMatchObject({ value: 65.6, unit: "ml/kg/min", localDate: "2026-11-29" });
  expect(observations.filter(row => row.metric === "training_readiness")).toHaveLength(3);

  const again = await syncGarminMetrics({ db: x.db, user: x.users[0], garmin: source.garmin, days: 3, now });
  expect(again.vo2max).toMatchObject({ imported: 0, updated: 0, unchanged: 1 });
  expect(again.training_readiness).toMatchObject({ imported: 0, updated: 0, unchanged: 3 });

  await expect(syncGarminMetrics({ db: x.db, user: x.users[1], garmin: source.garmin, days: 1, now }))
    .rejects.toThrow("not bound");
});

test("a 429 on one metrics request stops the account and defers the rest", async () => {
  const x = fixture();
  const source = fakeMetrics();
  const now = new Date("2026-11-30T12:00:00Z");
  source.garmin.training.readiness = async (date: string | Date) => {
    source.calls.push(`readiness:${date instanceof Date ? date.toISOString() : date}`);
    throw new GarminRateLimitError("rate limited", 7200);
  };
  const report = await syncGarminMetrics({ db: x.db, user: x.users[0], garmin: source.garmin, days: 3, now });

  expect(report.stop).toMatchObject({ kind: "throttle", retryAfter: "2026-11-30T14:00:00.000Z" });
  expect(source.calls).toEqual(["vo2max:2026-11-28:2026-11-30", "readiness:2026-11-28"]);
  expect(report.training_readiness).toMatchObject({ queriedDays: 1, failed: 1 });
  expect(report.racePredictions).toBeNull();

  const auth = fixture();
  const denied = fakeMetrics();
  denied.garmin.training.maxMetricsRange = async (start: string | Date, end: string | Date) => {
    denied.calls.push(`vo2max:${start instanceof Date ? start.toISOString() : start}:${end instanceof Date ? end.toISOString() : end}`);
    throw new GarminAuthError("secret value");
  };
  const stopped = await syncGarminMetrics({ db: auth.db, user: auth.users[0], garmin: denied.garmin, days: 3, now });
  expect(stopped.stop).toMatchObject({ kind: "auth" });
  expect(denied.calls).toEqual(["vo2max:2026-11-28:2026-11-30"]);
  expect(stopped.training_readiness.queriedDays).toBe(0);
});
