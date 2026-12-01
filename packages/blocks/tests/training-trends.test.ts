import { afterEach, expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { closeFixtures, fixture } from "./training-fixture";
import { recordCompletedActivity, summarizeTrainingRange } from "../src/activities";
import { getActivityDetail, saveActivityDetail } from "../src/activity-details";
import { readRunningInput, readRunningInputs, readLatestRunningInput } from "../src/training-inputs";
import { RUNNING_TREND_WARMUP_DAYS } from "../src/index";
import { summarizeRunningTrends } from "../src/training-trends";
import { addDays } from "../src/time";

afterEach(closeFixtures);

function addRun(db: ReturnType<typeof fixture>["db"], userId: string, startedAt: string, values: {
  distanceMeters?: number; movingDurationSeconds?: number; durationSeconds?: number; elevationGainMeters?: number;
}) {
  return recordCompletedActivity(db, userId, userId === "user-2" ? "UTC" : "America/Chicago", {
    activityType: "run", startedAt, durationSeconds: values.durationSeconds ?? values.movingDurationSeconds ?? 600,
    ...(values.distanceMeters === undefined ? {} : { distanceMeters: values.distanceMeters }),
    ...(values.movingDurationSeconds === undefined ? {} : { movingDurationSeconds: values.movingDurationSeconds }),
    ...(values.elevationGainMeters === undefined ? {} : { elevationGainMeters: values.elevationGainMeters }),
  });
}

const emptyDetail = { laps: [], zones: { heartRate: [], power: [] }, weather: null };
const validDetail = {
  laps: [{ index: 1, distanceMeters: 1000, durationSeconds: 300, movingDurationSeconds: 295 }],
  zones: { heartRate: [{ zone: 1, seconds: 250, lowBoundary: 100 }, { zone: 2, seconds: 45, lowBoundary: 130 }], power: [] },
  weather: { temperatureC: 10, windSpeedKph: 5 },
};

test("running input reader is scoped, ordered, joined once, and parses detail components independently", () => {
  const x = fixture();
  const sameTimeFirst = addRun(x.db, x.alice, "2025-02-27T12:00:00Z", {});
  const sameTimeSecond = addRun(x.db, x.alice, "2025-02-27T12:00:00Z", {});
  const warmup = addRun(x.db, x.alice, "2025-02-28T18:00:00Z", { distanceMeters: 1000, movingDurationSeconds: 300 });
  const empty = addRun(x.db, x.alice, "2025-03-01T18:00:00Z", { distanceMeters: 1000, movingDurationSeconds: 300 });
  const valid = addRun(x.db, x.alice, "2025-03-02T18:00:00Z", { distanceMeters: 3000, movingDurationSeconds: 1200, elevationGainMeters: 20 });
  const corrupt = addRun(x.db, x.alice, "2025-03-09T07:30:00Z", { movingDurationSeconds: 500 });
  const other = addRun(x.db, x.bob, "2025-03-02T18:00:00Z", { distanceMeters: 5000, movingDurationSeconds: 1500 });
  saveActivityDetail(x.db, x.alice, empty.id, emptyDetail);
  saveActivityDetail(x.db, x.alice, valid.id, validDetail);
  saveActivityDetail(x.db, x.alice, corrupt.id, validDetail);
  x.sqlite.query("UPDATE activity_details SET laps_json = ?, zones_json = ?, weather_json = ? WHERE activity_id = ?")
    .run("not-json", JSON.stringify({ heartRate: [{ zone: 1, seconds: 250, lowBoundary: 100 }, { zone: 2, seconds: 45, lowBoundary: 130 }], power: [{ zone: 0, seconds: 45 }] }), JSON.stringify({ temperatureC: 10, windSpeedKph: 5 }), corrupt.id);

  const statements: string[] = [];
  const db = drizzle({ client: x.sqlite, logger: { logQuery: query => statements.push(query) } });
  const rows = readRunningInputs(db, x.alice, { startDate: "2025-02-27", endDate: "2025-03-09" });

  expect(rows.map(row => row.activity.id)).toEqual([sameTimeFirst.id, sameTimeSecond.id, warmup.id, empty.id, valid.id, corrupt.id].sort((left, right) => {
    const leftRow = [sameTimeFirst, sameTimeSecond, warmup, empty, valid, corrupt].find(row => row.id === left)!;
    const rightRow = [sameTimeFirst, sameTimeSecond, warmup, empty, valid, corrupt].find(row => row.id === right)!;
    return leftRow.startedAt.localeCompare(rightRow.startedAt) || leftRow.id.localeCompare(rightRow.id);
  }));
  expect(rows.some(row => row.activity.id === other.id)).toBe(false);
  expect(statements).toHaveLength(1);
  expect(statements[0]?.toLowerCase()).toContain("left join");
  expect(statements[0]?.toLowerCase()).toContain("activity_details");
  const byId = new Map(rows.map(row => [row.activity.id, row]));
  expect(byId.get(warmup.id)?.detail.laps.status).toBe("missing");
  expect(byId.get(warmup.id)?.detail.heartRateZones.status).toBe("missing");
  expect(byId.get(warmup.id)?.detail.weather.status).toBe("missing");
  expect(byId.get(empty.id)?.detail.laps).toEqual({ status: "available", value: [] });
  expect(byId.get(empty.id)?.detail.heartRateZones).toEqual({ status: "available", value: [] });
  expect(byId.get(empty.id)?.detail.weather.status).toBe("missing");
  expect(byId.get(valid.id)?.detail.laps).toEqual({ status: "available", value: validDetail.laps });
  expect(byId.get(corrupt.id)?.detail.laps.status).toBe("invalid");
  expect(byId.get(corrupt.id)?.detail.heartRateZones).toEqual({ status: "available", value: validDetail.zones.heartRate });
  expect(byId.get(corrupt.id)?.detail.powerZones.status).toBe("invalid");
  expect(byId.get(corrupt.id)?.detail.weather).toEqual({ status: "available", value: validDetail.weather });
  const trends = summarizeRunningTrends(rows, { startDate: "2025-02-27", endDate: "2025-03-09" }, "week");
  expect(trends.buckets.reduce((runs, bucket) => runs + bucket.runs, 0)).toBe(6);
  expect(trends.buckets.reduce((distance, bucket) => distance + (bucket.distanceMeters ?? 0), 0)).toBe(5000);
  expect(trends.buckets.reduce((count, bucket) => count + bucket.runsWithDistance, 0)).toBe(3);
  expect(trends.buckets.reduce((count, bucket) => count + bucket.runsWithMovingPace, 0)).toBe(3);
  expect(() => getActivityDetail(x.db, x.alice, corrupt.id)).toThrow();
  expect(readRunningInput(x.db, x.alice, valid.id)?.activity.id).toBe(valid.id);
  expect(readRunningInput(x.db, x.alice, other.id)).toBeUndefined();
  expect(readRunningInput(x.db, x.alice, "missing-activity-id")).toBeUndefined();
  expect(readLatestRunningInput(x.db, x.alice)?.activity.id).toBe(corrupt.id);
});

test("running trends use eligible moving-time pairs and preserve calendar and rolling semantics", () => {
  const x = fixture();
  const early = addRun(x.db, x.alice, "2025-02-28T18:00:00Z", { distanceMeters: 1000, movingDurationSeconds: 300, elevationGainMeters: 10 });
  const oldestWarmup = addRun(x.db, x.alice, "2024-12-09T18:00:00Z", { distanceMeters: 500, movingDurationSeconds: 150 });
  const inputBoundary = addRun(x.db, x.alice, `${addDays("2025-03-01", -RUNNING_TREND_WARMUP_DAYS)}T18:00:00Z`, { distanceMeters: 600, movingDurationSeconds: 180 });
  addRun(x.db, x.alice, "2025-03-01T18:00:00Z", { distanceMeters: 1000, movingDurationSeconds: 300, elevationGainMeters: 10 });
  addRun(x.db, x.alice, "2025-03-02T18:00:00Z", { distanceMeters: 3000, movingDurationSeconds: 1200, elevationGainMeters: 30 });
  const beforeDst = addRun(x.db, x.alice, "2025-03-09T07:30:00Z", { movingDurationSeconds: 500 });
  const afterDst = addRun(x.db, x.alice, "2025-03-09T09:30:00Z", { distanceMeters: 2000, movingDurationSeconds: 601, durationSeconds: 600 });
  addRun(x.db, x.bob, "2025-03-02T18:00:00Z", { distanceMeters: 9000, movingDurationSeconds: 1800 });
  expect(beforeDst.localDate).toBe("2025-03-09");
  expect(afterDst.localDate).toBe("2025-03-09");
  const inputs = readRunningInputs(x.db, x.alice, { startDate: addDays("2025-03-01", -RUNNING_TREND_WARMUP_DAYS), endDate: "2025-03-31" });
  const trends = summarizeRunningTrends(inputs, { startDate: "2025-03-01", endDate: "2025-03-31" }, "week");

  expect(trends.range).toEqual({ startDate: "2025-03-01", endDate: "2025-03-31", bucket: "week" });
  expect(trends.buckets[0]).toMatchObject({ startDate: "2025-03-01", endDate: "2025-03-02", partialPeriod: true, runs: 2, loggedDates: 2, movingPaceSecondsPerKm: 375, runsWithMovingPace: 2 });
  expect(trends.buckets[0]?.distanceMeters).toBe(4000);
  expect(trends.buckets[0]?.movingSeconds).toBe(1500);
  expect(trends.buckets[0]?.elevationGainMeters).toBe(40);
  expect(trends.buckets[0]?.runsWithDistance).toBe(2);
  expect(trends.buckets[0]?.runsWithMovingTime).toBe(2);
  expect(trends.buckets.find(bucket => bucket.startDate === "2025-03-03")).toMatchObject({ runs: 2, runsWithMovingPace: 0, distanceMeters: 2000, movingPaceSecondsPerKm: null });
  expect(trends.buckets.some(bucket => bucket.runs === 0)).toBe(true);
  expect(trends.buckets.some(bucket => "rest" in bucket || "restDay" in bucket)).toBe(false);
  expect(trends.rolling[0]?.date).toBe("2025-03-02");
  expect(trends.rolling[0]?.days7).toMatchObject({ runs: 3, distanceMeters: 5000, movingSeconds: 1800 });
  expect(trends.rolling[0]?.days28.distanceMeters).toBe(5000);
  expect(trends.rolling[0]?.days84).toMatchObject({ runs: 4, distanceMeters: 5500, movingSeconds: 1950, calendarDays: 84 });
  expect(trends.rolling[0]?.days7).not.toHaveProperty("restDays");
  expect(RUNNING_TREND_WARMUP_DAYS).toBe(83);
  expect(inputs.some(row => row.activity.id === early.id)).toBe(true);
  expect(inputs.some(row => row.activity.id === oldestWarmup.id)).toBe(true);
  expect(inputs.some(row => row.activity.id === inputBoundary.id)).toBe(true);
  expect(trends.rolling[0]?.days84.distanceMeters).toBe(5500);
  expect(summarizeRunningTrends(inputs, { startDate: "2025-02-01", endDate: "2025-03-31" }, "month").buckets.map(bucket => [bucket.startDate, bucket.endDate, bucket.partialPeriod]))
    .toEqual([["2025-02-01", "2025-02-28", false], ["2025-03-01", "2025-03-31", false]]);
});

test("summary and trends exclude impossible moving time from totals and pace", () => {
  const x = fixture();
  addRun(x.db, x.alice, "2026-10-05T12:00:00Z", { distanceMeters: 5000, movingDurationSeconds: 1800 });
  addRun(x.db, x.alice, "2026-10-05T13:00:00Z", { durationSeconds: 200, movingDurationSeconds: 400 });
  const range = { startDate: "2026-10-05", endDate: "2026-10-05" };
  const summary = summarizeTrainingRange(x.db, x.alice, range);
  const trends = summarizeRunningTrends(readRunningInputs(x.db, x.alice, range), range, "week");
  expect(summary.averagePaceSecondsPerKm).toBe(360);
  expect(summary.movingSeconds).toBe(1800);
  expect(trends.buckets[0]).toMatchObject({ movingPaceSecondsPerKm: 360, movingSeconds: 1800, runsWithMovingTime: 1, runsWithMovingPace: 1 });
});

test("trend ranges clip calendar periods, include zero-run buckets, and validate dates", () => {
  const trends = summarizeRunningTrends([], { startDate: "2025-01-08", endDate: "2025-02-02" }, "week");
  expect(trends.buckets.map(bucket => [bucket.startDate, bucket.endDate, bucket.partialPeriod, bucket.runs]))
    .toEqual([["2025-01-08", "2025-01-12", true, 0], ["2025-01-13", "2025-01-19", false, 0], ["2025-01-20", "2025-01-26", false, 0], ["2025-01-27", "2025-02-02", false, 0]]);
  expect(trends.buckets[0]).toMatchObject({ distanceMeters: null, runsWithDistance: 0, movingSeconds: null, runsWithMovingTime: 0, elevationGainMeters: null, movingPaceSecondsPerKm: null });
  expect(() => summarizeRunningTrends([], { startDate: "2025-02-02", endDate: "2025-01-01" }, "week")).toThrow();
  expect(() => summarizeRunningTrends([], { startDate: "2025-02-30", endDate: "2025-03-01" }, "week")).toThrow();
});
