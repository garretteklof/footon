import { afterEach, expect, test } from "bun:test";
import { closeFixtures, fixture } from "./training-fixture";
import {
  athleteProfileSchema,
  completedActivityInputSchema,
  countActivitiesAwaitingDetail,
  getActivitiesAwaitingDetail,
  getActivityDetail,
  getAthleteProfile,
  getCompletedActivities,
  getLatestCompletedActivity,
  recordCompletedActivity,
  saveActivityDetail,
  setAthleteProfile,
  summarizeTrainingRange,
  upsertImportedActivity,
} from "../src/index";

afterEach(closeFixtures);

test("athletic profiles store validated goals and records separately for each user", () => {
  const x = fixture();
  const profile = setAthleteProfile(x.db, x.alice, {
    runningBackground: "Club runner since 2018",
    trainingPreferences: ["Long run on Sunday"],
    goals: [{ description: "Run 40 km per week", targetDate: "2027-01-01" }],
    personalRecords: [{ event: "marathon", durationSeconds: 12300, achievedOn: "2026-09-20" }],
    targetRaces: [{ name: "Spring marathon", event: "marathon", date: "2027-04-18", goalTimeSeconds: 12000 }],
  });
  expect(profile).toMatchObject({ runningBackground: "Club runner since 2018", goals: [{ description: "Run 40 km per week" }] });
  expect(profile.updatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  expect(getAthleteProfile(x.db, x.alice)).toEqual(profile);
  expect(getAthleteProfile(x.db, x.bob)).toBeUndefined();
  expect(athleteProfileSchema.safeParse({ targetRaces: [{ name: "Invalid", event: "marathon", date: "2026-02-30" }] }).success).toBe(false);
  expect(athleteProfileSchema.safeParse({ personalRecords: [{ event: "10K", durationSeconds: 0 }] }).success).toBe(false);
});

test("imported activities distinguish inserts, unchanged repeats, and provider revisions", () => {
  const x = fixture();
  const input = {
    activityType: "run" as const,
    startedAt: "2026-10-20T15:00:00Z",
    durationSeconds: 3600,
    movingDurationSeconds: 3500,
    distanceMeters: 10000,
    averageHeartRateBpm: 140,
    maxHeartRateBpm: 170,
    source: "garmin",
    sourceKey: "activity-42",
  };
  const first = upsertImportedActivity(x.db, x.alice, "America/Los_Angeles", input);
  x.sqlite.query("UPDATE completed_activities SET note = ? WHERE id = ?").run("Personal note", first.record.id);
  const repeated = upsertImportedActivity(x.db, x.alice, "America/Los_Angeles", input);
  const revised = upsertImportedActivity(x.db, x.alice, "America/Los_Angeles", {
    ...input,
    durationSeconds: 3610,
    distanceMeters: 10050,
    averageHeartRateBpm: 142,
  });
  const manual = recordCompletedActivity(x.db, x.alice, "America/Los_Angeles", {
    activityType: "run",
    startedAt: input.startedAt,
    durationSeconds: 1200,
  });

  expect(first.status).toBe("imported");
  expect(repeated.status).toBe("unchanged");
  expect(revised.status).toBe("updated");
  expect(revised.record.id).toBe(first.record.id);
  expect(revised.record).toMatchObject({ durationSeconds: 3610, distanceMeters: 10050, movingDurationSeconds: 3500, averageHeartRateBpm: 142, maxHeartRateBpm: 170, note: "Personal note" });
  expect(manual.source).toBe("manual");
  expect(getCompletedActivities(x.db, x.alice, { startDate: "2026-10-20", endDate: "2026-10-20" })).toHaveLength(2);
  expect(() => upsertImportedActivity(x.db, x.alice, "UTC", { ...input, source: "manual" })).toThrow();
});

test("reimporting an existing source key preserves its original event timezone and local date", () => {
  const x = fixture();
  const input = {
    activityType: "run" as const, startedAt: "2026-10-05T01:00:00Z", durationSeconds: 1800,
    distanceMeters: 5000, source: "garmin", sourceKey: "week-boundary",
  };
  const first = upsertImportedActivity(x.db, x.alice, "UTC", input);
  const movedProfile = upsertImportedActivity(x.db, x.alice, "America/Los_Angeles", input);
  expect(first.record).toMatchObject({ localDate: "2026-10-05", timezone: "UTC" });
  expect(movedProfile).toMatchObject({ status: "unchanged", record: { localDate: "2026-10-05", timezone: "UTC" } });
});

test("completed activities normalize local dates, deduplicate imports, and isolate users", () => {
  const x = fixture();
  const beforeDst = recordCompletedActivity(x.db, x.alice, "America/Los_Angeles", {
    activityType: "run", startedAt: "2026-03-08T07:30:00Z", durationSeconds: 3600, distanceMeters: 10000,
    source: "garmin", sourceKey: "activity-1",
  });
  const afterDst = recordCompletedActivity(x.db, x.alice, "America/Los_Angeles", {
    activityType: "run", startedAt: "2026-03-08T08:30:00Z", durationSeconds: 1800, distanceMeters: 5000,
    source: "garmin", sourceKey: "activity-2",
  });
  const duplicate = recordCompletedActivity(x.db, x.alice, "America/Los_Angeles", {
    activityType: "run", startedAt: "2026-03-08T07:30:00Z", durationSeconds: 3600, distanceMeters: 10000,
    source: "garmin", sourceKey: "activity-1",
  });
  expect(beforeDst).toMatchObject({ startedAt: "2026-03-08T07:30:00.000Z", localDate: "2026-03-07" });
  expect(afterDst.localDate).toBe("2026-03-08");
  expect(duplicate.id).toBe(beforeDst.id);
  expect(getCompletedActivities(x.db, x.alice, { startDate: "2026-03-07", endDate: "2026-03-08" })).toHaveLength(2);
  expect(getCompletedActivities(x.db, x.bob, { startDate: "2026-03-07", endDate: "2026-03-08" })).toEqual([]);
  expect(completedActivityInputSchema.safeParse({ activityType: "unknown", startedAt: "2026-03-08T08:30:00Z", durationSeconds: 3 }).success).toBe(false);
  expect(() => recordCompletedActivity(x.db, x.alice, "Not/A_Timezone", {
    activityType: "run", startedAt: "2026-03-08T08:30:00Z", durationSeconds: 60,
  })).toThrow();
  expect(() => recordCompletedActivity(x.db, x.alice, "UTC", {
    activityType: "run", startedAt: "2026-03-08T08:30:00", durationSeconds: 60,
  })).toThrow();
  expect(x.sqlite.query("SELECT count(*) AS count FROM completed_activities").get()).toEqual({ count: 2 });
});

test("enrichment queue skips newer manual activities that cannot be fetched", () => {
  const x = fixture();
  const garmin = recordCompletedActivity(x.db, x.alice, "UTC", {
    activityType: "run", startedAt: "2026-10-19T15:00:00Z", durationSeconds: 1800,
    source: "garmin", sourceKey: "garmin:activity:older",
  });
  recordCompletedActivity(x.db, x.alice, "UTC", {
    activityType: "run", startedAt: "2026-10-20T15:00:00Z", durationSeconds: 1800,
  });
  expect(getActivitiesAwaitingDetail(x.db, x.alice, 1).map(row => row.id)).toEqual([garmin.id]);
  expect(countActivitiesAwaitingDetail(x.db, x.alice)).toBe(1);
});

test("profile defaults and activity records remain distinct from planned workouts", () => {
  const x = fixture();
  const profile = setAthleteProfile(x.db, x.alice, {});
  expect(profile).toMatchObject({ trainingPreferences: [], goals: [], personalRecords: [], targetRaces: [] });
  recordCompletedActivity(x.db, x.alice, "America/Chicago", {
    activityType: "strength", startedAt: "2026-10-20T15:00:00Z", durationSeconds: 2700, note: "Gym session",
  });
  expect(x.sqlite.query("SELECT count(*) AS count FROM training_accounts").get()).toEqual({ count: 0 });
  expect(getCompletedActivities(x.db, x.alice, { startDate: "2026-10-20", endDate: "2026-10-20" })[0]?.distanceMeters).toBeNull();
});

test("range summaries aggregate any span without returning activities", () => {
  const x = fixture();
  recordCompletedActivity(x.db, x.alice, "America/Los_Angeles", {
    activityType: "run", startedAt: "2020-01-01T15:00:00Z", durationSeconds: 3600, movingDurationSeconds: 3500,
    distanceMeters: 10000, averageHeartRateBpm: 140, maxHeartRateBpm: 170,
  });
  recordCompletedActivity(x.db, x.alice, "America/Los_Angeles", {
    activityType: "bike", startedAt: "2026-06-10T15:00:00Z", durationSeconds: 1800, movingDurationSeconds: 1800,
    distanceMeters: 20000, elevationGainMeters: 100,
  });

  const summary = summarizeTrainingRange(x.db, x.alice, { startDate: "2019-01-01", endDate: "2026-12-31" });
  expect(summary).toMatchObject({
    startDate: "2019-01-01", endDate: "2026-12-31", activityType: null, activities: 2, activeDays: 2,
    elapsedSeconds: 5400, movingSeconds: 5300, distanceMeters: 30000, elevationGainMeters: 100,
    activitiesWithDistance: 2, activitiesWithMovingTime: 2, averageHeartRateBpm: 140, maxHeartRateBpm: 170,
  });
  expect(summary.averagePaceSecondsPerKm).toBeCloseTo(5300 / 30, 6);
  expect(summary.byType).toMatchObject({ run: 1, bike: 1, swim: 0 });

  expect(summarizeTrainingRange(x.db, x.alice, { startDate: "2019-01-01", endDate: "2026-12-31", activityType: "run" }))
    .toMatchObject({ activityType: "run", activities: 1, distanceMeters: 10000 });
  expect(summarizeTrainingRange(x.db, x.alice, { startDate: "2030-01-01", endDate: "2030-12-31" }))
    .toMatchObject({ activities: 0, activeDays: 0, distanceMeters: 0, averagePaceSecondsPerKm: null, averageHeartRateBpm: null });
});

test("Garmin activity detail is stored per activity, isolated per user, and queues for enrichment", () => {
  const x = fixture();
  const activity = recordCompletedActivity(x.db, x.alice, "America/Los_Angeles", {
    activityType: "run", startedAt: "2026-10-20T15:00:00Z", durationSeconds: 3600, distanceMeters: 10000,
    source: "garmin", sourceKey: "garmin:activity:queue-1",
  });
  recordCompletedActivity(x.db, x.bob, "UTC", { activityType: "run", startedAt: "2026-10-21T15:00:00Z", durationSeconds: 1800 });

  expect(getActivitiesAwaitingDetail(x.db, x.alice, 10).map(row => row.id)).toEqual([activity.id]);
  expect(countActivitiesAwaitingDetail(x.db, x.alice)).toBe(1);
  expect(countActivitiesAwaitingDetail(x.db, x.alice, { startDate: "2026-11-01", endDate: "2026-11-30" })).toBe(0);

  const detail = saveActivityDetail(x.db, x.alice, activity.id, {
    laps: [{
      index: 1, distanceMeters: 1000, durationSeconds: 300, movingDurationSeconds: 295,
      averageHeartRateBpm: 140, maxHeartRateBpm: 165, elevationGainMeters: 12, calories: 90,
      averageCadence: 160, averagePowerWatts: 240, maxPowerWatts: 300,
    }],
    zones: { heartRate: [{ zone: 1, seconds: 600, lowBoundary: 107 }], power: [] },
    weather: { temperatureC: 7.2, humidityPercent: 93, windSpeedKph: 21, windDirection: "n", condition: "Cloudy", station: "KMDW" },
  });
  expect(detail.laps[0]).toMatchObject({ index: 1, distanceMeters: 1000, averageHeartRateBpm: 140 });
  expect(getActivityDetail(x.db, x.alice, activity.id)).toMatchObject({
    activityId: activity.id, zones: { heartRate: [{ zone: 1, seconds: 600 }] }, weather: { humidityPercent: 93 },
  });
  expect(getActivityDetail(x.db, x.bob, activity.id)).toBeUndefined();
  expect(() => saveActivityDetail(x.db, x.bob, activity.id, { laps: [], zones: { heartRate: [], power: [] }, weather: null }))
    .toThrow("Unknown activity");
  expect(countActivitiesAwaitingDetail(x.db, x.alice)).toBe(0);

  saveActivityDetail(x.db, x.alice, activity.id, { laps: [], zones: { heartRate: [], power: [] }, weather: null });
  expect(getActivityDetail(x.db, x.alice, activity.id)?.laps).toEqual([]);
  expect(getActivityDetail(x.db, x.alice, activity.id)?.weather).toBeNull();
  expect(getLatestCompletedActivity(x.db, x.alice)?.id).toBe(activity.id);
});
