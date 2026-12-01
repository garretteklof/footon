import { expect, test } from "bun:test";
import type { RunningInput } from "../src/training-inputs";
import { describeWorkout, summarizeIntensity } from "../src/workout-analysis";
import { buildRunningBaseline, compareRunningWorkouts, rankSimilarWorkouts } from "../src/workout-comparison";
function run(id: string, distances: number[], seconds: number[]): RunningInput {
  const distanceMeters = distances.reduce((sum, value) => sum + value, 0);
  const movingDurationSeconds = seconds.reduce((sum, value) => sum + value, 0);
  return {
    activity: {
      id, userId: "athlete", activityType: "run", startedAt: "2025-03-01T12:00:00.000Z", localDate: "2025-03-01", timezone: "UTC",
      durationSeconds: movingDurationSeconds + 20, movingDurationSeconds, distanceMeters, elevationGainMeters: null,
      averageHeartRateBpm: 150, maxHeartRateBpm: 170, name: null, source: "garmin", sourceKey: null, note: null,
    },
    detail: {
      laps: { status: "available", value: distances.map((distance, index) => ({
        index: index + 1, distanceMeters: distance, durationSeconds: seconds[index], movingDurationSeconds: seconds[index],
      })) },
      heartRateZones: { status: "missing" }, powerZones: { status: "missing" }, weather: { status: "missing" },
    },
  };
}

function historicalRun(id: string, day: string, distance = 1000, moving = 300, source = "garmin", gain: number | null = null, hr: number | null = 150): RunningInput {
  const input = run(id, [distance], [moving]);
  input.activity.localDate = day;
  input.activity.startedAt = `${day}T12:00:00.000Z`;
  input.activity.distanceMeters = distance;
  input.activity.movingDurationSeconds = moving;
  input.activity.durationSeconds = moving + 10;
  input.activity.source = source;
  input.activity.elevationGainMeters = gain;
  input.activity.averageHeartRateBpm = hr;
  return input;
}
test("workout structure abstains on varied mile auto-splits instead of inventing intervals", () => {
  const input = run("mile-grid", [1609, 1609, 1609, 1609, 900], [500, 430, 500, 430, 280]);
  expect(describeWorkout(input).label).toBe("variable");
  expect(describeWorkout(input).lapPattern).toBe("distance_grid");
  expect(describeWorkout(input).segments).toEqual([]);
});

test("grid guard applies to the proposed repeat span, not only the full lap list", () => {
  const input = run("mixed-prefix", [100, 500, 1609, 1609, 1609, 1609, 1609, 1609], [40, 150, 480, 560, 480, 560, 480, 560]);
  const result = describeWorkout(input);
  expect(result.label).not.toBe("repeated_efforts");
  expect(result.lapPattern).toBe("distance_grid");
  expect(result.thresholds.repeatedEffortsMatched).toBeNull();
});

test("trimmed lap evidence retains grid facts and eligible lap counts", () => {
  const short = run("short-grid", [100, 1000, 1000, 1000], [30, 300, 300, 300]);
  expect(describeWorkout(short)).toMatchObject({ reason: "too_few_laps", lapPattern: "distance_grid", thresholds: { lapCountAtLeast4: false } });
  const mismatch = run("grid-mismatch", [1000, 1000, 1000, 1000], [300, 300, 300, 300]);
  mismatch.activity.distanceMeters = 5000;
  mismatch.activity.movingDurationSeconds = 1500;
  expect(describeWorkout(mismatch)).toMatchObject({ reason: "lap_coverage_mismatch", lapPattern: "distance_grid" });
});

test("workout structure identifies repeated efforts, steady running, and progression from lap evidence", () => {
  const repeated = run("repeats", [400, 200, 400, 200, 400, 200], [80, 120, 80, 120, 80, 120]);
  expect(describeWorkout(repeated).label).toBe("repeated_efforts");
  expect(describeWorkout(repeated).segments.map(segment => segment.role)).toEqual(["faster", "slower", "faster", "slower", "faster", "slower"]);

  const steady = run("steady", [1000, 1000, 1000, 1000], [300, 301, 299, 300]);
  expect(describeWorkout(steady).label).toBe("steady");

  const progression = run("progression", [1000, 1000, 1000, 1000, 1000, 1000], [360, 350, 340, 330, 320, 310]);
  expect(describeWorkout(progression).label).toBe("progression");
});

test("intensity keeps exact zone-boundary signatures separate and rejects unusable histograms", () => {
  const first = run("zones-a", [1000, 1000, 1000, 1000], [150, 150, 150, 150]);
  first.detail.heartRateZones = { status: "available", value: [
    { zone: 1, seconds: 220, lowBoundary: 100 }, { zone: 2, seconds: 280, lowBoundary: 130 },
  ] };
  first.detail.powerZones = { status: "available", value: [
    { zone: 1, seconds: 0, lowBoundary: 0 }, { zone: 2, seconds: 0, lowBoundary: 200 },
  ] };
  const second = run("zones-b", [1000, 1000, 1000, 1000], [150, 150, 150, 150]);
  second.detail.heartRateZones = { status: "available", value: [
    { zone: 1, seconds: 220, lowBoundary: 101 }, { zone: 2, seconds: 280, lowBoundary: 131 },
  ] };
  const withinTolerance = run("zone-rounding", [1000, 1000, 1000, 1000], [150, 150, 150, 150]);
  withinTolerance.detail.heartRateZones = { status: "available", value: [
    { zone: 1, seconds: 320, lowBoundary: 100 }, { zone: 2, seconds: 300, lowBoundary: 130 },
  ] };
  const lowCoverage = run("zones-low", [1000, 1000, 1000, 1000], [150, 150, 150, 150]);
  lowCoverage.detail.heartRateZones = { status: "available", value: [
    { zone: 1, seconds: 200, lowBoundary: 100 }, { zone: 2, seconds: 200, lowBoundary: 130 },
  ] };
  const averageOnly = run("average-only", [1000, 1000, 1000, 1000], [150, 150, 150, 150]);
  const result = summarizeIntensity([first, second, withinTolerance, lowCoverage, averageOnly]);
  expect(result.eligibleRuns).toBe(5);
  expect(result.heartRate.runsWithUsableZones).toBe(3);
  expect(result.heartRate.schemes).toHaveLength(2);
  expect(result.heartRate.schemes.map(scheme => scheme.signature[0]?.lowBoundary)).toEqual([100, 101]);
  expect(result.heartRate.schemes[0]?.warnings).toContain("zone_time_exceeds_moving");
  expect(result.heartRate.exclusions).toMatchObject({ low_zone_coverage: 1, missing_zones: 1 });
  expect(result.power.runsWithUsableZones).toBe(0);
  expect(result.power.exclusions.zero_zone_time).toBe(1);
});
test("malformed lap ordering and invalid moving-time coverage abstain", () => {
  const duplicate = run("duplicate", [1000, 1000, 1000, 1000], [300, 300, 300, 300]);
  duplicate.detail.laps = { status: "available", value: [1, 1, 3, 4].map(index => ({ index, distanceMeters: 1000, durationSeconds: 300, movingDurationSeconds: 300 })) };
  expect(describeWorkout(duplicate).label).toBe("unknown");
  expect(describeWorkout(duplicate).reason).toBe("invalid_laps");

  const mismatch = run("mismatch", [1000, 1000, 1000, 1000], [300, 300, 300, 300]);
  mismatch.activity.movingDurationSeconds = 1000;
  expect(describeWorkout(mismatch).label).toBe("unknown");
  expect(describeWorkout(mismatch).reason).toBe("lap_coverage_mismatch");

  const gap = run("gap", [1000, 1000, 1000, 1000], [300, 300, 300, 300]);
  gap.detail.laps = { status: "available", value: [1, 2, 4, 5].map(index => ({ index, distanceMeters: 1000, durationSeconds: 300, movingDurationSeconds: 300 })) };
  expect(describeWorkout(gap).reason).toBe("invalid_laps");
});

test("short boundary laps are trimmed even when doing so leaves too few inferable laps", () => {
  const input = run("short-boundary", [100, 1000, 1000, 1000], [30, 300, 300, 300]);
  expect(describeWorkout(input).label).toBe("unknown");
  expect(describeWorkout(input).reason).toBe("too_few_laps");
});

test("running baseline enforces prior-window sample and date thresholds and abstains on invalid pace", () => {
  const target = historicalRun("target", "2025-03-01");
  const candidates = ["2025-02-20", "2025-02-21", "2025-02-22", "2025-02-23", "2025-02-24"]
    .map((day, index) => historicalRun(`baseline-${index}`, day, 1000, 300 + index * 10));
  const baseline = buildRunningBaseline(target, candidates);
  expect(baseline.status).toBe("available");
  if (baseline.status === "available") {
    expect(baseline.matches).toBe(5);
    expect(baseline.distinctDates).toBe(5);
    expect(baseline.pace.medianSecondsPerKm).toBe(320);
    expect(baseline.pace.lowerQuartileSecondsPerKm).toBe(310);
    expect(baseline.pace.upperQuartileSecondsPerKm).toBe(330);
    expect(baseline.pace.deltaSecondsPerKm).toBe(-20);
    expect(baseline.terrain).toBe("terrain_unmatched");
  }
  const invalid = historicalRun("invalid-target", "2025-03-01", 0, 300);
  expect(buildRunningBaseline(invalid, candidates)).toMatchObject({ status: "insufficient_data", reason: "invalid_target_pace" });
  expect(buildRunningBaseline(target, candidates.slice(0, 4))).toMatchObject({ status: "insufficient_data", reason: "insufficient_matches" });
  expect(buildRunningBaseline(target, [
    ...candidates, historicalRun("window-edge", "2025-01-04"), historicalRun("same-day", "2025-03-01"), historicalRun("future", "2025-03-02"),
  ])).toMatchObject({ status: "available", matches: 6 });
  const targetWithoutHr = historicalRun("target-without-hr", "2025-03-01", 1000, 300, "garmin", null, null);
  expect(buildRunningBaseline(targetWithoutHr, candidates)).toMatchObject({ status: "available", averageHeartRateBpm: { deltaBpm: null } });
  const repeatedDays = ["2025-02-20", "2025-02-20", "2025-02-21", "2025-02-21", "2025-02-22"]
    .map((day, index) => historicalRun(`repeat-day-${index}`, day));
  expect(buildRunningBaseline(target, repeatedDays)).toMatchObject({ status: "insufficient_data", reason: "insufficient_matches", matches: 5, distinctDates: 3 });
  const oneDayHr = ["2025-02-20", "2025-02-21", "2025-02-22", "2025-02-23", "2025-02-24"]
    .map((day, index) => historicalRun(`hr-day-${index}`, day, 1000, 300, "garmin", null, index === 0 ? 130 : null));
  expect(buildRunningBaseline(target, oneDayHr)).toMatchObject({
    status: "available", activityIds: expect.any(Array), heartRateMatches: 1, heartRateDistinctDates: 1, averageHeartRateBpm: null,
  });
  const zeroTerrain = ["2025-02-20", "2025-02-21", "2025-02-22", "2025-02-23", "2025-02-24"]
    .map((day, index) => historicalRun(`zero-terrain-${index}`, day, 1000, 300, "garmin", 30));

  const terrainTarget = historicalRun("terrain-target", "2025-03-01", 1000, 300, "garmin", 10);
  const terrainCandidates = ["2025-02-20", "2025-02-21", "2025-02-22", "2025-02-23", "2025-02-24"]
    .map((day, index) => historicalRun(`terrain-${index}`, day, 1000, 300, "garmin", 10));
  terrainCandidates.push(historicalRun("wrong-climb", "2025-02-25", 1000, 300, "garmin", 25));
  terrainCandidates.push(historicalRun("unknown-climb", "2025-02-26"));
  expect(buildRunningBaseline(terrainTarget, zeroTerrain)).toMatchObject({ status: "insufficient_data", matches: 0, terrain: "terrain_unmatched" });
  expect(buildRunningBaseline(terrainTarget, terrainCandidates)).toMatchObject({ status: "available", matches: 5, terrain: "matched" });
});

test("similarity excludes target day and future runs and breaks equal scores by recency then UUID", () => {
  const target = historicalRun("target", "2025-03-01");
  const candidates = [
    historicalRun("z-recent", "2025-02-28"), historicalRun("a-recent", "2025-02-28"),
    historicalRun("same-day", "2025-03-01"), historicalRun("future", "2025-03-02"),
    historicalRun("wrong-source", "2025-02-27", 1000, 300, "manual"),
  ];
  const result = rankSimilarWorkouts(target, candidates, 5);
  expect(result.status).toBe("available");
  expect(result.candidateCount).toBe(2);
  expect(result.matches.map(match => match.activity.id)).toEqual(["a-recent", "z-recent"]);
});

test("similarity applies inclusive distance and moving-time gates and reports an empty eligible set", () => {
  const target = historicalRun("target", "2025-03-01");
  const candidates = [
    historicalRun("distance-low-edge", "2025-02-28", 750, 180),
    historicalRun("distance-high-edge", "2025-02-27", 1250, 495),
    historicalRun("too-short", "2025-02-26", 749, 300),
    historicalRun("too-long", "2025-02-25", 1251, 300),
    historicalRun("too-fast-time", "2025-02-24", 1000, 179),
    historicalRun("too-slow-time", "2025-02-23", 1000, 496),
  ];
  expect(rankSimilarWorkouts(target, candidates).matches.map(match => match.activity.id)).toEqual(["distance-low-edge", "distance-high-edge"]);
  expect(rankSimilarWorkouts(target, []).matches).toEqual([]);
});

test("comparison reports signed unadjusted differences and descriptive later references", () => {
  const target = historicalRun("target", "2025-03-01", 1000, 300, "garmin", null, 150);
  const later = historicalRun("later", "2025-03-02", 1200, 360, "garmin", null, 155);
  const comparison = compareRunningWorkouts(target, later);
  expect(comparison.comparisonQuality).toContain("descriptive_later_reference");
  expect(comparison.differences.distanceMeters).toBe(-200);
  expect(comparison.differences.movingSeconds).toBe(-60);
  expect(comparison.differences.paceSecondsPerKm).toBe(0);
  expect(comparison.differences.averageHeartRateBpm).toBe(-5);
  expect(comparison.context.terrain).toBe("unknown");
});

test("comparison distance and moving-time gates are measured against the target", () => {
  const target = historicalRun("target", "2025-03-01", 1000, 300);
  const reference = historicalRun("reference", "2025-02-28", 1300, 490);
  const comparison = compareRunningWorkouts(target, reference);
  expect(comparison.similarityGates.distance).toBe(false);
  expect(comparison.similarityGates.movingTime).toBe(true);
});

test("comparison reports side-by-side climbing density without correcting pace", () => {
  const target = historicalRun("target", "2025-03-01", 1000, 300, "garmin", 10);
  const reference = historicalRun("reference", "2025-02-28", 2000, 600, "garmin", 50);
  const comparison = compareRunningWorkouts(target, reference);
  expect(comparison.context.climbingDensityMetersPerKm).toEqual([10, 25]);
  expect(comparison.context.terrain).toBe("different");
  expect(comparison.context.flags).toContain("terrain_difference");
  expect(comparison.differences.paceSecondsPerKm).toBe(0);
});

test("comparison evaluates each zone axis independently and requires exact boundary signatures", () => {
  const target = historicalRun("target", "2025-03-01");
  const reference = historicalRun("reference", "2025-02-28");
  target.detail.heartRateZones = { status: "available", value: [
    { zone: 1, seconds: 200, lowBoundary: 100 }, { zone: 2, seconds: 100, lowBoundary: 130 },
  ] };
  reference.detail.heartRateZones = { status: "available", value: [
    { zone: 1, seconds: 100, lowBoundary: 100 }, { zone: 2, seconds: 200, lowBoundary: 130 },
  ] };
  const comparison = compareRunningWorkouts(target, reference);
  expect(comparison.zoneShareDifferences?.heartRate).toEqual([1 / 3, -1 / 3]);
  expect(comparison.zoneShareDifferences?.power).toBeNull();
  reference.detail.heartRateZones = { status: "available", value: [
    { zone: 1, seconds: 400, lowBoundary: 101 }, { zone: 2, seconds: 200, lowBoundary: 131 },
  ] };
  expect(compareRunningWorkouts(target, reference).zoneShareDifferences).toBeNull();
});
