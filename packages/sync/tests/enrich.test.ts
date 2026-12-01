import { afterEach, expect, test } from "bun:test";
import { getActivityDetail, upsertImportedActivity } from "@footon/blocks";
import { GarminRateLimitError } from "@footon/garmin";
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

function fakeEnrich(options: { rateLimitOnce?: boolean } = {}) {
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
    db: x.db, user: x.users[0], garmin: source.garmin, limit: 1, onProgress: message => progress.push(message),
  });

  expect(report).toMatchObject({ requested: 1, enriched: 1, failed: 0 });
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

  const again = await enrichGarminActivities({ db: x.db, user: x.users[0], garmin: source.garmin, limit: 1 });
  expect(again).toMatchObject({ requested: 1, enriched: 1, remaining: 0 });
  const third = await enrichGarminActivities({ db: x.db, user: x.users[0], garmin: source.garmin });
  expect(third).toMatchObject({ requested: 0, enriched: 0, remaining: 0 });
});

test("enrichment keeps failures queued and retries rate limits", async () => {
  const x = fixture();
  const activity = x.activity(301, "2026-11-29T15:00:00Z");
  const waits: number[] = [];
  const source = fakeEnrich({ rateLimitOnce: true });
  const report = await enrichGarminActivities({ db: x.db, user: x.users[0], garmin: source.garmin, wait: async ms => { waits.push(ms); } });
  expect(waits).toEqual([0]);
  expect(report).toMatchObject({ enriched: 1, failed: 0, remaining: 0 });
  expect(getActivityDetail(x.db, "alice", activity.id)?.laps).toHaveLength(2);

  const broken: GarminEnrichClient = { ...source.garmin, activities: { ...source.garmin.activities, splits: async () => { throw new Error("boom"); } } };
  const other = x.activity(302, "2026-11-28T15:00:00Z");
  const failed = await enrichGarminActivities({ db: x.db, user: x.users[0], garmin: broken });
  expect(failed).toMatchObject({ requested: 1, enriched: 0, failed: 1, remaining: 1 });
  expect(failed.issues[0]).toMatchObject({ activityId: other.id });
  expect(getActivityDetail(x.db, "alice", other.id)).toBeUndefined();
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
