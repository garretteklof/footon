import { expect, test } from "bun:test";
import {
  localNoonAt,
  normalizeActivity,
  normalizeHrvRange,
  normalizeRestingHeartRate,
  normalizeSleepDaily,
  normalizeTrainingReadiness,
  normalizeWeightRange,
} from "../src/normalize";

const ready = <T>(result: { status: string; value?: T }) => {
  expect(result.status).toBe("ready");
  if (result.status !== "ready" || !result.value) throw new Error("Expected a normalized record");
  return result.value;
};

test("activity normalization maps Garmin summary units and stable activity identity", () => {
  const activity = ready(normalizeActivity({
    activityId: 101,
    activityName: "Morning run",
    startTimeGMT: "2026-10-20T15:00:00Z",
    startTimeLocal: "2026-10-20T08:00:00",
    activityType: { typeKey: "running" },
    distance: 5025,
    duration: 1810,
    movingDuration: 1760,
    averageHR: 144,
    maxHR: 171,
    elevationGain: 22,
  }, "America/Los_Angeles"));

  expect(activity).toMatchObject({
    activityType: "run", startedAt: "2026-10-20T15:00:00.000Z", durationSeconds: 1810,
    movingDurationSeconds: 1760, distanceMeters: 5025, elevationGainMeters: 22,
    averageHeartRateBpm: 144, maxHeartRateBpm: 171, source: "garmin", sourceKey: "garmin:activity:101",
  });
});

test("activity normalization reads summary fields from summaryDTO", () => {
  const activity = ready(normalizeActivity({
    activityId: 202,
    activityType: { typeKey: "running" },
    summaryDTO: {
      startTimeGMT: "2026-10-21T15:00:00Z", duration: 1200, movingDuration: 1150,
      distance: 3500, averageHR: 138, maxHR: 160, elevationGain: 18,
    },
  }, "UTC"));

  expect(activity).toMatchObject({
    startedAt: "2026-10-21T15:00:00.000Z", durationSeconds: 1200, movingDurationSeconds: 1150,
    distanceMeters: 3500, averageHeartRateBpm: 138, maxHeartRateBpm: 160, elevationGainMeters: 18,
  });
});

test("date-only daily observations use local noon across a daylight-saving transition", () => {
  const observedAt = localNoonAt("2026-03-08", "America/Los_Angeles");
  expect(observedAt).toBe("2026-03-08T19:00:00.000Z");
  expect(normalizeRestingHeartRate([{ calendarDate: "2026-03-08", value: 51 }], "America/Los_Angeles")[0])
    .toMatchObject({ status: "ready", value: { metric: "resting_heart_rate", value: 51, unit: "bpm", observedAt, sourceKey: "garmin:rhr:2026-03-08" } });
});

test("HRV and sleep summaries map known fields to canonical units", () => {
  const hrv = ready(normalizeHrvRange({ hrvSummaries: [{ calendarDate: "2026-10-20", lastNightAvg: 42.5 }] }, "UTC")[0]);
  const sleep = ready(normalizeSleepDaily([{ calendarDate: "2026-10-20", values: { totalSleepTimeInSeconds: 28_800 } }], "UTC")[0]);
  expect(hrv).toMatchObject({ metric: "hrv_rmssd", value: 42.5, unit: "ms", sourceKey: "garmin:hrv_rmssd:2026-10-20" });
  expect(sleep).toMatchObject({ metric: "sleep_duration", value: 480, unit: "minutes", sourceKey: "garmin:sleep_duration:2026-10-20" });
});

test("weight measurements convert grams to kilograms and use stable Garmin sample IDs", () => {
  const timestampGMT = Date.parse("2026-10-20T14:10:00Z");
  const weight = ready(normalizeWeightRange({ dailyWeightSummaries: [{ summaryDate: "2026-10-20", allWeightMetrics: [{
    samplePk: 1234, calendarDate: "2026-10-20", timestampGMT, weight: 72_500,
  }] }] }, "America/Los_Angeles")[0]);
  expect(weight).toMatchObject({
    metric: "body_weight", value: 72.5, unit: "kg", observedAt: "2026-10-20T14:10:00.000Z",
    sourceKey: "garmin:weight:1234",
  });
});

test("training readiness never relabels a different calendar date", () => {
  expect(normalizeTrainingReadiness([{ calendarDate: "2026-10-04", score: 25 }], "2026-10-05", "UTC"))
    .toMatchObject({ status: "skipped", reason: "Training readiness date does not match the requested date", reference: "readiness:2026-10-05" });
  expect(normalizeTrainingReadiness([{ calendarDate: "2026-10-05", score: 25 }], "2026-10-05", "UTC"))
    .toMatchObject({ status: "ready", value: { value: 25, sourceKey: "garmin:readiness:2026-10-05" } });
});

test("missing values are skipped and malformed non-null values fail closed", () => {
  const missing = normalizeRestingHeartRate([{ calendarDate: "2026-10-20", value: null }], "UTC");
  const malformed = normalizeRestingHeartRate([{ calendarDate: "2026-10-21", value: "52" }], "UTC");
  const missingWeight = normalizeWeightRange({ dailyWeightSummaries: [] }, "UTC");
  const unexpectedWeightShape = normalizeWeightRange({ totalAverage: {} }, "UTC");
  const malformedWeightSummary = normalizeWeightRange({ dailyWeightSummaries: [{ numOfWeightEntries: 1, allWeightMetrics: "bad" }] }, "UTC");
  const badActivity = normalizeActivity({ activityId: 2, duration: "long" }, "UTC");
  expect(missing[0]).toMatchObject({ status: "skipped" });
  expect(malformed[0]).toMatchObject({ status: "failed" });
  expect(missingWeight).toEqual([]);
  expect(unexpectedWeightShape[0]).toMatchObject({ status: "failed" });
  expect(malformedWeightSummary[0]).toMatchObject({ status: "failed" });
  expect(badActivity).toMatchObject({ status: "failed" });
});
