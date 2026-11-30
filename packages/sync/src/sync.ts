import {
  getCompletedActivities,
  upsertImportedActivity,
  type CompletedActivity,
  type CompletedActivityInput,
} from "@footon/blocks";
import type { Garmin } from "@footon/garmin";
import { getSyncWindows, getUncoveredSyncRanges, syncAttempts, syncState, type FootonDb, type SyncOutcome } from "@footon/storage";
import {
  getObservations,
  upsertImportedObservation,
  type Observation,
  type ObservationInput,
} from "@footon/vitals";
import type { Athlete } from "@footon/storage";
import { requireGarminAccount } from "./account";
import {
  normalizeActivity,
  normalizeHrvRange,
  normalizeRestingHeartRate,
  normalizeSleepDaily,
  normalizeWeightRange,
  type Normalized,
} from "./normalize";

export type GarminSyncClient = {
  profile: { get(): Promise<{ profileId: number }> };
  activities: Pick<Garmin["activities"], "listByDate">;
  wellness: Pick<Garmin["wellness"], "restingHeartRate" | "hrvRange" | "sleepDaily">;
  weight: Pick<Garmin["weight"], "list">;
};

export const SYNC_DATASETS = [
  "activities",
  "resting_heart_rate",
  "hrv_rmssd",
  "sleep_duration",
  "body_weight",
] as const;
export type SyncDataset = typeof SYNC_DATASETS[number];
export type SyncCounts = { imported: number; updated: number; unchanged: number; skipped: number; failed: number };
export type SyncIssue = { dataset: SyncDataset; reference: string; reason: string };
export type SyncReport = {
  provider: "garmin";
  range: { startDate: string; endDate: string };
  dryRun: boolean;
  datasets: Record<SyncDataset, SyncCounts>;
  outcomes: Record<SyncDataset, SyncOutcome>;
  totals: SyncCounts;
  issues: SyncIssue[];
};

type SyncRequest = {
  db: FootonDb;
  user: Pick<Athlete, "id" | "timezone">;
  garmin: GarminSyncClient;
  range: { startDate: string; endDate: string };
  dryRun?: boolean;
  now?: Date;
};

const emptyCounts = (): SyncCounts => ({ imported: 0, updated: 0, unchanged: 0, skipped: 0, failed: 0 });
const addDays = (date: string, days: number) => {
  const value = new Date(`${date}T00:00:00.000Z`);
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
};

function validDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function validateRange(range: { startDate: string; endDate: string }) {
  if (!validDate(range.startDate) || !validDate(range.endDate)) throw new Error("Sync dates must use valid YYYY-MM-DD format");
  if (range.startDate > range.endDate) throw new Error("Sync start date must not be after end date");
  return range;
}

function localDateAt(date: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone, year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(date);
  const get = (type: string) => parts.find(part => part.type === type)?.value;
  const year = get("year");
  const month = get("month");
  const day = get("day");
  if (!year || !month || !day) throw new Error("Could not derive the local date");
  return `${year}-${month}-${day}`;
}

function genericRequestError(error: unknown): string {
  if (error instanceof Error && error.name.startsWith("Garmin")) return "Garmin request failed; endpoint details were omitted";
  return "Garmin request failed; error details were omitted";
}

function localRange(range: { startDate: string; endDate: string }) {
  return { startDate: addDays(range.startDate, -1), endDate: addDays(range.endDate, 1) };
}

function sameActivity(existing: CompletedActivity, input: CompletedActivityInput, timezone: string): boolean {
  return existing.activityType === input.activityType
    && existing.startedAt === new Date(input.startedAt).toISOString()
    && existing.timezone === timezone
    && existing.durationSeconds === input.durationSeconds
    && existing.movingDurationSeconds === (input.movingDurationSeconds ?? null)
    && existing.distanceMeters === (input.distanceMeters ?? null)
    && existing.elevationGainMeters === (input.elevationGainMeters ?? null)
    && existing.averageHeartRateBpm === (input.averageHeartRateBpm ?? null)
    && existing.maxHeartRateBpm === (input.maxHeartRateBpm ?? null)
    && existing.name === (input.name ?? null)
    && existing.source === input.source
    && existing.sourceKey === input.sourceKey
    && (input.note === undefined || existing.note === input.note);
}

function sameObservation(existing: Observation, input: ObservationInput, timezone: string): boolean {
  return existing.metric === input.metric
    && existing.value === input.value
    && existing.unit === input.unit
    && existing.observedAt === new Date(input.observedAt!).toISOString()
    && existing.timezone === timezone
    && existing.source === input.source
    && existing.sourceKey === input.sourceKey
    && (input.note === undefined || existing.note === input.note);
}

function countNormalization<T>(result: Normalized<T>, counts: SyncCounts, dataset: SyncDataset, issues: SyncIssue[]) {
  if (result.status === "skipped") {
    counts.skipped++;
    return;
  }
  if (result.status === "failed") {
    counts.failed++;
    issues.push({ dataset, reference: result.reference, reason: result.reason });
  }
}

function writeState(db: FootonDb, userId: string, dataset: SyncDataset, range: SyncRequest["range"], status: SyncOutcome, now: Date, issue?: SyncIssue) {
  const key = { userId, provider: "garmin", dataset };
  db.transaction(tx => {
    tx.insert(syncAttempts).values({ ...key, ...range, attemptedAt: now.toISOString(), status }).run();
    const windows = getSyncWindows(tx, userId, key.provider, dataset);
    const startDate = windows[0].startDate;
    const endDate = windows.reduce((end, window) => window.endDate > end ? window.endDate : end, range.endDate);
    const firstGap = getUncoveredSyncRanges(windows, { startDate, endDate })[0];
    const lastSuccessfulEnd = !firstGap ? endDate : firstGap.startDate === startDate ? null : addDays(firstGap.startDate, -1);
    const state = { lastSuccessfulEnd, lastAttemptAt: now.toISOString(), status, lastError: issue?.reason ?? null };
    tx.insert(syncState).values({ ...key, ...state }).onConflictDoUpdate({
      target: [syncState.userId, syncState.provider, syncState.dataset], set: state,
    }).run();
  });
}

function countOutcome(status: "imported" | "updated" | "unchanged", counts: SyncCounts) {
  counts[status]++;
}

function recordIssue(dataset: SyncDataset, reference: string, reason: string, counts: SyncCounts, issues: SyncIssue[]) {
  counts.failed++;
  const issue = { dataset, reference, reason };
  issues.push(issue);
  return issue;
}

export async function runGarminSync(request: SyncRequest): Promise<SyncReport> {
  const range = validateRange(request.range);
  if (!request.user.id.trim()) throw new Error("A Footon user ID is required");
  await requireGarminAccount(request.db, request.user.id, request.garmin);
  const dryRun = request.dryRun ?? false;
  const now = request.now ?? new Date();
  const report: SyncReport = {
    provider: "garmin",
    range,
    dryRun,
    datasets: Object.fromEntries(SYNC_DATASETS.map(dataset => [dataset, emptyCounts()])) as Record<SyncDataset, SyncCounts>,
    outcomes: Object.fromEntries(SYNC_DATASETS.map(dataset => [dataset, "unattempted"])) as Record<SyncDataset, SyncOutcome>,
    totals: emptyCounts(),
    issues: [],
  };
  const existingRange = localRange(range);
  const knownActivities = dryRun ? getCompletedActivities(request.db, request.user.id, existingRange) : [];
  const knownObservations = dryRun ? getObservations(request.db, request.user.id, existingRange) : [];
  let stopAfterRequestError = false;

  const execute = async <T>(dataset: SyncDataset, fetch: () => Promise<T>, normalize: (raw: T) => Normalized<CompletedActivityInput | ObservationInput>[], persist: (value: CompletedActivityInput | ObservationInput) => "imported" | "updated" | "unchanged", classify: (value: CompletedActivityInput | ObservationInput) => "imported" | "updated" | "unchanged") => {
    const counts = report.datasets[dataset];
    let stateIssue: SyncIssue | undefined;
    let normalized: Normalized<CompletedActivityInput | ObservationInput>[] = [];
    const attempted = !stopAfterRequestError;
    if (!attempted) {
      stateIssue = { dataset, reference: "request", reason: "Not requested after an earlier Garmin endpoint error" };
      report.issues.push(stateIssue);
    } else {
      try {
        normalized = normalize(await fetch());
      } catch (error) {
        stateIssue = recordIssue(dataset, "request", genericRequestError(error), counts, report.issues);
        stopAfterRequestError = true;
      }
    }
    for (const result of normalized) {
      if (result.status !== "ready") {
        const before = counts.failed;
        countNormalization(result, counts, dataset, report.issues);
        if (counts.failed > before) stateIssue ??= report.issues.at(-1);
        continue;
      }
      try {
        countOutcome(dryRun ? classify(result.value) : persist(result.value), counts);
      } catch {
        stateIssue = recordIssue(dataset, result.reference, "Domain API rejected or could not store the record", counts, report.issues);
      }
    }
    const stored = counts.imported + counts.updated + counts.unchanged;
    const status = !attempted ? "unattempted" : counts.failed ? stored ? "partial" : "failed" : stored ? "complete" : "empty";
    report.outcomes[dataset] = status;
    if (!dryRun) writeState(request.db, request.user.id, dataset, range, status, now, stateIssue);
  };

  await execute("activities", () => request.garmin.activities.listByDate(range.startDate, range.endDate), raw => {
    if (!Array.isArray(raw)) return [ { status: "failed", reference: "activities:range", reason: "Activity response is not an array" } ];
    return raw.map(item => normalizeActivity(item, request.user.timezone));
  }, value => {
    if (!("activityType" in value)) throw new Error("Wrong domain record type");
    return upsertImportedActivity(request.db, request.user.id, request.user.timezone, value).status;
  }, value => {
    if (!("activityType" in value)) throw new Error("Wrong domain record type");
    const existing = knownActivities.find(row => row.source === "garmin" && row.sourceKey === value.sourceKey);
    return !existing ? "imported" : sameActivity(existing, value, request.user.timezone) ? "unchanged" : "updated";
  });

  await execute("resting_heart_rate", () => request.garmin.wellness.restingHeartRate(range.startDate, range.endDate), raw => {
    if (!Array.isArray(raw)) return [{ status: "failed", reference: "rhr:range", reason: "Resting heart-rate response is not an array" }];
    return normalizeRestingHeartRate(raw, request.user.timezone);
  }, value => {
    if (!("metric" in value)) throw new Error("Wrong domain record type");
    return upsertImportedObservation(request.db, request.user.id, request.user.timezone, value).status;
  }, value => {
    if (!("metric" in value)) throw new Error("Wrong domain record type");
    const existing = knownObservations.find(row => row.source === "garmin" && row.sourceKey === value.sourceKey);
    return !existing ? "imported" : sameObservation(existing, value, request.user.timezone) ? "unchanged" : "updated";
  });

  await execute("hrv_rmssd", () => request.garmin.wellness.hrvRange(range.startDate, range.endDate), raw => normalizeHrvRange(raw, request.user.timezone), value => {
    if (!("metric" in value)) throw new Error("Wrong domain record type");
    return upsertImportedObservation(request.db, request.user.id, request.user.timezone, value).status;
  }, value => {
    if (!("metric" in value)) throw new Error("Wrong domain record type");
    const existing = knownObservations.find(row => row.source === "garmin" && row.sourceKey === value.sourceKey);
    return !existing ? "imported" : sameObservation(existing, value, request.user.timezone) ? "unchanged" : "updated";
  });

  await execute("sleep_duration", () => request.garmin.wellness.sleepDaily(range.startDate, range.endDate), raw => {
    if (!Array.isArray(raw)) return [{ status: "failed", reference: "sleep:range", reason: "Sleep response is not an array" }];
    return normalizeSleepDaily(raw, request.user.timezone);
  }, value => {
    if (!("metric" in value)) throw new Error("Wrong domain record type");
    return upsertImportedObservation(request.db, request.user.id, request.user.timezone, value).status;
  }, value => {
    if (!("metric" in value)) throw new Error("Wrong domain record type");
    const existing = knownObservations.find(row => row.source === "garmin" && row.sourceKey === value.sourceKey);
    return !existing ? "imported" : sameObservation(existing, value, request.user.timezone) ? "unchanged" : "updated";
  });

  await execute("body_weight", () => request.garmin.weight.list(range.startDate, range.endDate), raw => normalizeWeightRange(raw, request.user.timezone), value => {
    if (!("metric" in value)) throw new Error("Wrong domain record type");
    return upsertImportedObservation(request.db, request.user.id, request.user.timezone, value).status;
  }, value => {
    if (!("metric" in value)) throw new Error("Wrong domain record type");
    const existing = knownObservations.find(row => row.source === "garmin" && row.sourceKey === value.sourceKey);
    return !existing ? "imported" : sameObservation(existing, value, request.user.timezone) ? "unchanged" : "updated";
  });

  for (const dataset of SYNC_DATASETS) {
    for (const key of Object.keys(report.totals) as (keyof SyncCounts)[]) report.totals[key] += report.datasets[dataset][key];
  }
  return report;
}

export function getIncrementalRange(db: FootonDb, userId: string, today: string, lookbackDays = 7, overlapDays = 2) {
  if (!validDate(today)) throw new Error("today must use valid YYYY-MM-DD format");
  if (!Number.isInteger(lookbackDays) || lookbackDays < 1 || lookbackDays > 3660) throw new Error("lookbackDays must be an integer from 1 to 3660");
  if (!Number.isInteger(overlapDays) || overlapDays < 0 || overlapDays > 30) throw new Error("overlapDays must be an integer from 0 to 30");
  const candidates = [addDays(today, -(lookbackDays - 1))];
  for (const dataset of SYNC_DATASETS) {
    const windows = getSyncWindows(db, userId, "garmin", dataset);
    const first = windows[0]?.startDate;
    if (!first || first > today) continue;
    const gap = getUncoveredSyncRanges(windows, { startDate: first, endDate: today })[0];
    if (gap) candidates.push(gap.startDate);
    if (overlapDays && gap?.startDate !== first) {
      const lastCovered = gap ? addDays(gap.startDate, -1) : today;
      candidates.push(addDays(lastCovered, -overlapDays));
    }
  }
  const startDate = candidates.sort()[0];
  return { startDate: startDate > today ? today : startDate, endDate: today };
}

export async function runGarminIncrementalSync(options: Omit<SyncRequest, "range"> & { today?: string; lookbackDays?: number; overlapDays?: number }) {
  const today = options.today ?? localDateAt(options.now ?? new Date(), options.user.timezone);
  const range = getIncrementalRange(options.db, options.user.id, today, options.lookbackDays, options.overlapDays);
  return runGarminSync({ ...options, range });
}
