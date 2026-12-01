import type { RunningInput } from "./training-inputs";
import { addDays, validateDate } from "./time";

export type RunningTrendRange = { startDate: string; endDate: string };
export type RunningTrendBucket = "week" | "month";
export const RUNNING_TREND_WARMUP_DAYS = 83;

export type RunningVolume = {
  calendarDays: number;
  runs: number;
  loggedDates: number;
  durationSeconds: number;
  distanceMeters: number | null;
  runsWithDistance: number;
  movingSeconds: number | null;
  runsWithMovingTime: number;
  elevationGainMeters: number | null;
  runsWithElevationGain: number;
  movingPaceSecondsPerKm: number | null;
  runsWithMovingPace: number;
};

export type RunningTrendBucketResult = RunningVolume & {
  startDate: string;
  endDate: string;
  partialPeriod: boolean;
};

export type RunningRollingAnchor = {
  date: string;
  days7: RunningVolume;
  days28: RunningVolume;
  days84: RunningVolume;
};

export type RunningTrends = {
  range: RunningTrendRange & { bucket: RunningTrendBucket };
  buckets: RunningTrendBucketResult[];
  rolling: RunningRollingAnchor[];
};

type Period = { startDate: string; endDate: string; partialPeriod: boolean; calendarDays: number };
type DailySums = {
  runs: number;
  loggedDates: number;
  durationSeconds: number;
  distanceMeters: number;
  runsWithDistance: number;
  movingSeconds: number;
  runsWithMovingTime: number;
  elevationGainMeters: number;
  runsWithElevationGain: number;
  paceDistanceMeters: number;
  paceMovingSeconds: number;
  runsWithMovingPace: number;
};

const SUM_KEYS = [
  "runs", "loggedDates", "durationSeconds", "distanceMeters", "runsWithDistance", "movingSeconds",
  "runsWithMovingTime", "elevationGainMeters", "runsWithElevationGain", "paceDistanceMeters",
  "paceMovingSeconds", "runsWithMovingPace",
] as const satisfies readonly (keyof DailySums)[];
type SumKey = typeof SUM_KEYS[number];

function daysBetween(startDate: string, endDate: string): number {
  return Temporal.PlainDate.from(startDate).until(Temporal.PlainDate.from(endDate), { largestUnit: "days" }).days + 1;
}

function periodFor(date: string, bucket: RunningTrendBucket) {
  const day = Temporal.PlainDate.from(date);
  if (bucket === "week") {
    const start = day.subtract({ days: day.dayOfWeek - 1 });
    return { startDate: start.toString(), endDate: start.add({ days: 6 }).toString() };
  }
  const start = day.with({ day: 1 });
  return { startDate: start.toString(), endDate: start.add({ months: 1 }).subtract({ days: 1 }).toString() };
}

function createPeriods(range: RunningTrendRange, bucket: RunningTrendBucket): Period[] {
  const periods: Period[] = [];
  let cursor = range.startDate;
  while (cursor <= range.endDate) {
    const full = periodFor(cursor, bucket);
    const startDate = full.startDate < range.startDate ? range.startDate : full.startDate;
    const endDate = full.endDate > range.endDate ? range.endDate : full.endDate;
    periods.push({
      startDate,
      endDate,
      partialPeriod: startDate !== full.startDate || endDate !== full.endDate,
      calendarDays: daysBetween(startDate, endDate),
    });
    cursor = addDays(endDate, 1);
  }
  return periods;
}

function makeDaySums(rows: readonly RunningInput[]): DailySums {
  const result: DailySums = {
    runs: rows.length,
    loggedDates: rows.length ? 1 : 0,
    durationSeconds: 0,
    distanceMeters: 0,
    runsWithDistance: 0,
    movingSeconds: 0,
    runsWithMovingTime: 0,
    elevationGainMeters: 0,
    runsWithElevationGain: 0,
    paceDistanceMeters: 0,
    paceMovingSeconds: 0,
    runsWithMovingPace: 0,
  };
  for (const { activity } of rows) {
    result.durationSeconds += activity.durationSeconds;
    if (activity.distanceMeters !== null) {
      result.distanceMeters += activity.distanceMeters;
      result.runsWithDistance++;
    }
    if (activity.movingDurationSeconds !== null) {
      result.movingSeconds += activity.movingDurationSeconds;
      result.runsWithMovingTime++;
    }
    if (activity.elevationGainMeters !== null) {
      result.elevationGainMeters += activity.elevationGainMeters;
      result.runsWithElevationGain++;
    }
    const distanceMeters = activity.distanceMeters;
    const movingSeconds = activity.movingDurationSeconds;
    if (distanceMeters !== null && distanceMeters > 0 && movingSeconds !== null && movingSeconds > 0 && movingSeconds <= activity.durationSeconds) {
      result.paceDistanceMeters += distanceMeters;
      result.paceMovingSeconds += movingSeconds;
      result.runsWithMovingPace++;
    }
  }
  return result;
}

function prepareDaily(inputs: readonly RunningInput[], startDate: string, endDate: string) {
  const rowsByDate = new Map<string, RunningInput[]>();
  for (const input of inputs) {
    const date = input.activity.localDate;
    if (date < startDate || date > endDate) continue;
    const rows = rowsByDate.get(date);
    if (rows) rows.push(input);
    else rowsByDate.set(date, [input]);
  }
  const daily: DailySums[] = [];
  const indexByDate = new Map<string, number>();
  const dayCount = daysBetween(startDate, endDate);
  for (let index = 0; index < dayCount; index++) {
    const date = addDays(startDate, index);
    indexByDate.set(date, index);
    daily.push(makeDaySums(rowsByDate.get(date) ?? []));
  }
  return { daily, indexByDate };
}

function makePrefix(daily: readonly DailySums[]) {
  const prefix = Object.fromEntries(SUM_KEYS.map(key => [key, [0]])) as Record<SumKey, number[]>;
  for (const day of daily) {
    for (const key of SUM_KEYS) prefix[key].push(prefix[key][prefix[key].length - 1] + day[key]);
  }
  return prefix;
}

function prefixVolume(
  prefix: Record<SumKey, number[]>,
  startIndex: number,
  endIndex: number,
  calendarDays: number,
): RunningVolume {
  const total = (key: SumKey) => prefix[key][endIndex + 1] - prefix[key][startIndex];
  const sums: DailySums = {
    runs: total("runs"),
    loggedDates: total("loggedDates"),
    durationSeconds: total("durationSeconds"),
    distanceMeters: total("distanceMeters"),
    runsWithDistance: total("runsWithDistance"),
    movingSeconds: total("movingSeconds"),
    runsWithMovingTime: total("runsWithMovingTime"),
    elevationGainMeters: total("elevationGainMeters"),
    runsWithElevationGain: total("runsWithElevationGain"),
    paceDistanceMeters: total("paceDistanceMeters"),
    paceMovingSeconds: total("paceMovingSeconds"),
    runsWithMovingPace: total("runsWithMovingPace"),
  };
  return {
    calendarDays,
    runs: sums.runs,
    loggedDates: sums.loggedDates,
    durationSeconds: sums.durationSeconds,
    distanceMeters: sums.runsWithDistance ? sums.distanceMeters : null,
    runsWithDistance: sums.runsWithDistance,
    movingSeconds: sums.runsWithMovingTime ? sums.movingSeconds : null,
    runsWithMovingTime: sums.runsWithMovingTime,
    elevationGainMeters: sums.runsWithElevationGain ? sums.elevationGainMeters : null,
    runsWithElevationGain: sums.runsWithElevationGain,
    movingPaceSecondsPerKm: sums.paceDistanceMeters > 0 ? 1000 * sums.paceMovingSeconds / sums.paceDistanceMeters : null,
    runsWithMovingPace: sums.runsWithMovingPace,
  };
}

function assertSameDateRange(range: RunningTrendRange): RunningTrendRange {
  const startDate = validateDate(range.startDate);
  const endDate = validateDate(range.endDate);
  if (startDate > endDate) throw new Error("startDate must not be after endDate");
  return { startDate, endDate };
}

/** Computes logged run volume on demand. Coverage and interpretation are added by App. */
export function summarizeRunningTrends(
  inputs: readonly RunningInput[],
  rawRange: RunningTrendRange,
  bucket: RunningTrendBucket,
): RunningTrends {
  if (bucket !== "week" && bucket !== "month") throw new Error("bucket must be week or month");
  const range = assertSameDateRange(rawRange);
  const periods = createPeriods(range, bucket);
  const firstDate = addDays(periods[0].endDate, -RUNNING_TREND_WARMUP_DAYS);
  const lastDate = periods[periods.length - 1].endDate;
  const { daily, indexByDate } = prepareDaily(inputs, firstDate, lastDate);
  const prefix = makePrefix(daily);
  const volumeFor = (startDate: string, endDate: string, calendarDays: number) => {
    const startIndex = indexByDate.get(startDate);
    const endIndex = indexByDate.get(endDate);
    if (startIndex === undefined || endIndex === undefined) throw new Error("volume window is outside the prepared calendar");
    return prefixVolume(prefix, startIndex, endIndex, calendarDays);
  };
  const buckets = periods.map(period => ({
    ...period,
    ...volumeFor(period.startDate, period.endDate, period.calendarDays),
  }));
  const rolling = periods.map(period => {
    const date = period.endDate;
    const window = (days: number) => {
      const startDate = addDays(date, -(days - 1));
      return volumeFor(startDate, date, days);
    };
    return { date, days7: window(7), days28: window(28), days84: window(84) };
  });
  return { range: { ...range, bucket }, buckets, rolling };
}
