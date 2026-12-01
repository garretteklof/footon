import {
  buildRunningBaseline, compareRunningWorkouts, describeWorkout, getCompletedActivity, rankSimilarWorkouts,
  readLatestRunningInput, readRunningInput, readRunningInputs, RUNNING_TREND_WARMUP_DAYS,
  summarizeIntensity, summarizeRunningTrends,
  type RunningInput, type RunningTrendBucket,
} from "@footon/blocks";
import { getUncoveredSyncRanges, getSyncWindows, type Athlete, type FootonDb } from "@footon/storage";
import { getObservations, summarizeDailyBaselines, type Observation, type VitalBaseline } from "@footon/vitals";
import type { AppContext } from "./workflows";

export type TrainingTrendsQuery = { startDate?: string; endDate?: string; bucket?: RunningTrendBucket };
export type AnalyzeWorkoutQuery = { activityId?: string };
export type FindSimilarWorkoutsQuery = { activityId: string; limit?: number };
export type CompareWorkoutsQuery = { activityId: string; againstId: string };
export type PublicRun = Pick<RunningInput["activity"],
  "id" | "activityType" | "startedAt" | "localDate" | "timezone" | "durationSeconds" | "movingDurationSeconds"
  | "distanceMeters" | "elevationGainMeters" | "averageHeartRateBpm" | "maxHeartRateBpm" | "source">;
export type QueryCoverage = { queriedDays: number; calendarDays: number; complete: boolean };
export type TrainingTrends = {
  schemaVersion: 1;
  range: { startDate: string; endDate: string; bucket: RunningTrendBucket; timezone: string; dateBasis: "stored_local_date"; incomplete: boolean };
  buckets: (ReturnType<typeof summarizeRunningTrends>["buckets"][number] & { coverage: QueryCoverage })[];
  rolling: (ReturnType<typeof summarizeRunningTrends>["rolling"][number] & { coverage: { days7: QueryCoverage; days28: QueryCoverage; days84: QueryCoverage } })[];
  intensity: ReturnType<typeof summarizeIntensity>;
  vitals: VitalBaseline[];
  quality: { dateBasis: "stored_local_date"; warmupDays: number; activityQueryCoverage: QueryCoverage };
};
export type PublicWeather = { status: "missing" | "invalid" | "available"; temperatureC: number | null; windSpeedKph: number | null; humidityPercent: number | null };
export type WorkoutAnalysis = {
  schemaVersion: 1; status: "available"; activity: PublicRun;
  detailQuality: { laps: string; heartRateZones: string; powerZones: string; weather: string };
  structure: ReturnType<typeof describeWorkout>;
  intensity: ReturnType<typeof summarizeIntensity>;
  weather: PublicWeather; vitals: VitalBaseline[]; baseline: ReturnType<typeof buildRunningBaseline>;
};
export type UnsupportedWorkout = { schemaVersion: 1; status: "unsupported"; reason: "unsupported_activity_type" };
export type WorkoutAnalysisResult = WorkoutAnalysis | UnsupportedWorkout | null;
export type SimilarWorkoutsResult = {
  schemaVersion: 1; status: "available" | "insufficient_data"; reason?: "invalid_target_pace";
  target: PublicRun; candidateCount: number;
  matches: { activity: PublicRun; score: number; match: { distancePenalty: number; terrainPenalty: number; shapePenalty: number }; paceSecondsPerKm: number; pattern: string }[];
};
export type WorkoutComparisonResult = {
  schemaVersion: 1; target: PublicRun; reference: PublicRun;
  comparison: Omit<ReturnType<typeof compareRunningWorkouts>, "target" | "reference" | "structures">;
  structures: ReturnType<typeof compareRunningWorkouts>["structures"];
  contexts: {
    target: { weather: PublicWeather; vitals: VitalBaseline[]; baseline: ReturnType<typeof buildRunningBaseline> };
    reference: { weather: PublicWeather; vitals: VitalBaseline[]; baseline: ReturnType<typeof buildRunningBaseline> };
  };
};

const addDays = (date: string, days: number) => Temporal.PlainDate.from(date).add({ days }).toString();
function date(value: string): string {
  const parsed = Temporal.PlainDate.from(value);
  if (parsed.toString() !== value) throw new Error("Dates must use YYYY-MM-DD format");
  return value;
}
function dayCount(startDate: string, endDate: string) {
  return Temporal.PlainDate.from(startDate).until(Temporal.PlainDate.from(endDate)).days + 1;
}
function todayAt(now: Date, timezone: string) {
  return Temporal.Instant.from(now.toISOString()).toZonedDateTimeISO(timezone).toPlainDate().toString();
}
function capturedNow(ctx: AppContext) {
  const now = ctx.now();
  if (!(now instanceof Date) || !Number.isFinite(now.getTime())) throw new Error("App clock returned an invalid date");
  return now;
}
function snapshot<T>(ctx: AppContext, read: (db: FootonDb) => T): T {
  return ctx.db.transaction(tx => read(tx as FootonDb));
}
function publicActivity(activity: RunningInput["activity"]): PublicRun {
  const { id, activityType, startedAt, localDate, timezone, durationSeconds, movingDurationSeconds, distanceMeters, elevationGainMeters, averageHeartRateBpm, maxHeartRateBpm, source } = activity;
  return { id, activityType, startedAt, localDate, timezone, durationSeconds, movingDurationSeconds, distanceMeters, elevationGainMeters, averageHeartRateBpm, maxHeartRateBpm, source };
}
function publicRun(input: RunningInput): PublicRun {
  return publicActivity(input.activity);
}
function publicWeather(input: RunningInput): PublicWeather {
  const detail = input.detail.weather;
  if (detail.status !== "available") return { status: detail.status, temperatureC: null, windSpeedKph: null, humidityPercent: null };
  return { status: "available", temperatureC: detail.value.temperatureC ?? null, windSpeedKph: detail.value.windSpeedKph ?? null, humidityPercent: detail.value.humidityPercent ?? null };
}
function coverage(windows: ReturnType<typeof getSyncWindows>, range: { startDate: string; endDate: string }): QueryCoverage {
  const calendarDays = dayCount(range.startDate, range.endDate);
  const uncovered = getUncoveredSyncRanges(windows, range).reduce((days, gap) => days + dayCount(gap.startDate, gap.endDate), 0);
  const queriedDays = Math.max(0, calendarDays - uncovered);
  return { queriedDays, calendarDays, complete: queriedDays === calendarDays };
}
function observationRange(observations: readonly Observation[], referenceDate: string) {
  return summarizeDailyBaselines(observations, { referenceDate });
}
function historyRange(inputs: RunningInput[], startDate: string, endDate: string) {
  return inputs.filter(input => input.activity.localDate >= startDate && input.activity.localDate <= endDate);
}
function trendRange(query: TrainingTrendsQuery, today: string, timezone: string) {
  if ((query.startDate === undefined) !== (query.endDate === undefined)) throw new Error("Provide both startDate and endDate, or neither");
  const startDate = query.startDate === undefined ? addDays(today, -28) : date(query.startDate);
  const endDate = query.endDate === undefined ? addDays(today, -1) : date(query.endDate);
  if (startDate > endDate) throw new Error("startDate must not be after endDate");
  if (endDate > today) throw new Error("endDate must not be in the future");
  const bucket = query.bucket ?? "week";
  if (bucket !== "week" && bucket !== "month") throw new Error("bucket must be week or month");
  return { startDate, endDate, bucket, timezone, dateBasis: "stored_local_date" as const, incomplete: endDate === today };
}
function periodReferenceDate(endDate: string, today: string) {
  const next = addDays(endDate, 1);
  return next > today ? today : next;
}

/** Read-only local training history and successful Garmin query coverage. */
export function getTrainingTrends(ctx: AppContext, athlete: Athlete, query: TrainingTrendsQuery = {}): TrainingTrends {
  const today = todayAt(capturedNow(ctx), athlete.timezone);
  const range = trendRange(query, today, athlete.timezone);
  const warmStart = addDays(range.startDate, -RUNNING_TREND_WARMUP_DAYS);
  const anchorDate = periodReferenceDate(range.endDate, today);
  const [inputs, windows, observations] = snapshot(ctx, db => [
    readRunningInputs(db, athlete.id, { startDate: warmStart, endDate: range.endDate }),
    getSyncWindows(db, athlete.id, "garmin", "activities", { startDate: warmStart, endDate: range.endDate }),
    getObservations(db, athlete.id, { startDate: addDays(anchorDate, -35), endDate: addDays(anchorDate, -1) }),
  ] as const);
  const trends = summarizeRunningTrends(inputs, range, range.bucket);
  const displayInputs = historyRange(inputs, range.startDate, range.endDate);
  const queryCoverage = coverage(windows, { startDate: warmStart, endDate: range.endDate });
  return {
    schemaVersion: 1, range,
    buckets: trends.buckets.map(bucket => ({ ...bucket, coverage: coverage(windows, bucket) })),
    rolling: trends.rolling.map(anchor => ({
      ...anchor,
      coverage: {
        days7: coverage(windows, { startDate: addDays(anchor.date, -6), endDate: anchor.date }),
        days28: coverage(windows, { startDate: addDays(anchor.date, -27), endDate: anchor.date }),
        days84: coverage(windows, { startDate: addDays(anchor.date, -83), endDate: anchor.date }),
      },
    })),
    intensity: summarizeIntensity(displayInputs),
    vitals: observationRange(observations, anchorDate),
    quality: { dateBasis: "stored_local_date", warmupDays: RUNNING_TREND_WARMUP_DAYS, activityQueryCoverage: queryCoverage },
  };
}

type WorkoutSnapshot = { input: RunningInput; history: RunningInput[]; observations: Observation[]; referenceDate: string };
function workoutSnapshot(ctx: AppContext, athleteId: string, id: string | undefined, latest: boolean, today: string): WorkoutSnapshot | UnsupportedWorkout | null {
  return snapshot(ctx, db => {
    const input = latest ? readLatestRunningInput(db, athleteId) : id ? readRunningInput(db, athleteId, id) : undefined;
    if (!input) {
      const activity = !latest && id ? getCompletedActivity(db, athleteId, id) : undefined;
      return activity && activity.activityType !== "run" ? { schemaVersion: 1 as const, status: "unsupported" as const, reason: "unsupported_activity_type" as const } : null;
    }
    const referenceDate = input.activity.localDate > today ? today : input.activity.localDate;
    const history = readRunningInputs(db, athleteId, { startDate: addDays(input.activity.localDate, -56), endDate: addDays(input.activity.localDate, -1) });
    const observations = getObservations(db, athleteId, { startDate: addDays(referenceDate, -35), endDate: addDays(referenceDate, -1) });
    return { input, history, observations, referenceDate };
  });
}
/** Analyzes one run with stored lap, zone, weather and prior physiology evidence. */
export function analyzeWorkout(ctx: AppContext, athlete: Athlete, query: AnalyzeWorkoutQuery = {}): WorkoutAnalysisResult {
  const today = todayAt(capturedNow(ctx), athlete.timezone);
  const result = workoutSnapshot(ctx, athlete.id, query.activityId, query.activityId === undefined, today);
  if (!result || !("input" in result)) return result;
  const { input, history, observations, referenceDate } = result;
  return {
    schemaVersion: 1, status: "available", activity: publicRun(input),
    detailQuality: { laps: input.detail.laps.status, heartRateZones: input.detail.heartRateZones.status, powerZones: input.detail.powerZones.status, weather: input.detail.weather.status },
    structure: describeWorkout(input), intensity: summarizeIntensity([input]), weather: publicWeather(input),
    vitals: observationRange(observations, referenceDate), baseline: buildRunningBaseline(input, history),
  };
}

/** Ranks same-source prior runs using stored summaries and detail only. */
export function findSimilarWorkouts(ctx: AppContext, athlete: Athlete, query: FindSimilarWorkoutsQuery): SimilarWorkoutsResult | null {
  const result = snapshot(ctx, db => {
    const target = readRunningInput(db, athlete.id, query.activityId);
    if (!target) return null;
    const history = readRunningInputs(db, athlete.id, { startDate: addDays(target.activity.localDate, -365), endDate: addDays(target.activity.localDate, -1) });
    return { target, ranked: rankSimilarWorkouts(target, history, query.limit ?? 5) };
  });
  if (!result) return null;
  return {
    schemaVersion: 1, status: result.ranked.status, ...(result.ranked.reason ? { reason: result.ranked.reason } : {}),
    target: publicRun(result.target), candidateCount: result.ranked.candidateCount,
    matches: result.ranked.matches.map(match => ({
      activity: publicActivity(match.activity),
      score: match.score, match: { distancePenalty: match.distancePenalty, terrainPenalty: match.terrainPenalty, shapePenalty: match.shapePenalty },
      paceSecondsPerKm: match.paceSecondsPerKm, pattern: match.pattern,
    })),
  };
}

/** Compares two scoped runs side by side; later references remain descriptive. */
export function compareWorkouts(ctx: AppContext, athlete: Athlete, query: CompareWorkoutsQuery): WorkoutComparisonResult | null {
  const now = capturedNow(ctx), today = todayAt(now, athlete.timezone);
  const result = snapshot(ctx, db => {
    const target = readRunningInput(db, athlete.id, query.activityId);
    const reference = readRunningInput(db, athlete.id, query.againstId);
    if (!target || !reference || target.activity.id === reference.activity.id) return null;
    const targetDate = target.activity.localDate > today ? today : target.activity.localDate;
    const referenceDate = reference.activity.localDate > today ? today : reference.activity.localDate;
    const minDate = targetDate < referenceDate ? targetDate : referenceDate;
    const maxDate = targetDate > referenceDate ? targetDate : referenceDate;
    const history = readRunningInputs(db, athlete.id, { startDate: addDays(minDate, -56), endDate: addDays(maxDate, -1) });
    const observations = getObservations(db, athlete.id, { startDate: addDays(minDate, -35), endDate: addDays(maxDate, -1) });
    return { target, reference, history, observations, targetDate, referenceDate };
  });
  if (!result) return null;
  const core = compareRunningWorkouts(result.target, result.reference);
  const { target: _target, reference: _reference, structures: _structures, ...comparison } = core;
  return {
    schemaVersion: 1, target: publicRun(result.target), reference: publicRun(result.reference), comparison, structures: core.structures,
    contexts: {
      target: {
        weather: publicWeather(result.target), vitals: observationRange(result.observations, result.targetDate),
        baseline: buildRunningBaseline(result.target, historyRange(result.history, addDays(result.target.activity.localDate, -56), addDays(result.target.activity.localDate, -1))),
      },
      reference: {
        weather: publicWeather(result.reference), vitals: observationRange(result.observations, result.referenceDate),
        baseline: buildRunningBaseline(result.reference, historyRange(result.history, addDays(result.reference.activity.localDate, -56), addDays(result.reference.activity.localDate, -1))),
      },
    },
  };
}
