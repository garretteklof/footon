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
import { addDays, localDateAt, validDate } from "./dates";
import {
  activeProviderStop,
  GarminProviderStopError,
  providerStop,
  recordProviderAuthenticated,
  recordProviderStop,
  requireVerifiedGarminAccount,
  retryRateLimited,
  sleepMs,
  type ProviderStop,
  type Wait,
} from "./retry";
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

/** The additional activity reads that date a history import. */
export type GarminHistoryClient = GarminSyncClient & {
  activities: Pick<Garmin["activities"], "listByDate" | "count" | "list">;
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
export type HistoryStart = {
  startDate: string;
  source: "oldest-activity" | "default-horizon";
  estimated: boolean;
  reason: string;
};
export type DatasetCoverage = {
  queriedFrom: string | null;
  queriedTo: string | null;
  queriedDays: number;
  windows: number;
  emptyWindows: number;
};
export type SyncReport = {
  provider: "garmin";
  range: { startDate: string; endDate: string };
  dryRun: boolean;
  datasets: Record<SyncDataset, SyncCounts>;
  outcomes: Record<SyncDataset, SyncOutcome>;
  totals: SyncCounts;
  issues: SyncIssue[];
  history?: HistoryStart;
  windows?: { total: number; queried: number; skipped: number };
  coverage?: Record<SyncDataset, DatasetCoverage>;
  limitations?: string[];
  /** An account-level provider outcome that stopped this run; dataset outcomes stay separate. */
  stop?: ProviderStop;
};

type SyncRequest = {
  db: FootonDb;
  user: Pick<Athlete, "id" | "timezone">;
  garmin: GarminSyncClient;
  range: { startDate: string; endDate: string };
  dryRun?: boolean;
  now?: Date;
  /** Only these datasets are queried; the rest report unattempted. */
  datasets?: readonly SyncDataset[];
};

export type HistoryRequest = Omit<SyncRequest, "garmin" | "range" | "datasets"> & {
  garmin: GarminHistoryClient;
  /** Replaces full-history discovery. */
  range?: { startDate: string; endDate: string };
  /** Import from Garmin's earliest recorded activity through today. */
  all?: boolean;
  chunkDays?: number;
  onProgress?: (message: string) => void;
  /** Test seam for rate-limit waits. */
  wait?: Wait;
};

const emptyCounts = (): SyncCounts => ({ imported: 0, updated: 0, unchanged: 0, skipped: 0, failed: 0 });

function validateRange(range: { startDate: string; endDate: string }) {
  if (!validDate(range.startDate) || !validDate(range.endDate)) throw new Error("Sync dates must use valid YYYY-MM-DD format");
  if (range.startDate > range.endDate) throw new Error("Sync start date must not be after end date");
  return range;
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
  // A known cooldown makes zero provider calls, including the binding probe.
  const cooldown = activeProviderStop(request.db, request.user.id, "sso", now);
  if (cooldown) { report.stop = cooldown; return report; }
  await requireVerifiedGarminAccount(request.db, request.user.id, request.garmin, now, dryRun);
  const existingRange = localRange(range);
  const wanted = new Set<SyncDataset>(request.datasets ?? SYNC_DATASETS);
  const knownActivities = dryRun ? getCompletedActivities(request.db, request.user.id, existingRange) : [];
  const knownObservations = dryRun ? getObservations(request.db, request.user.id, existingRange) : [];
  let stopAfterRequestError = false;

  const execute = async <T>(dataset: SyncDataset, fetch: () => Promise<T>, normalize: (raw: T) => Normalized<CompletedActivityInput | ObservationInput>[], persist: (value: CompletedActivityInput | ObservationInput) => "imported" | "updated" | "unchanged", classify: (value: CompletedActivityInput | ObservationInput) => "imported" | "updated" | "unchanged") => {
    const counts = report.datasets[dataset];
    let stateIssue: SyncIssue | undefined;
    let normalized: Normalized<CompletedActivityInput | ObservationInput>[] = [];
    const attempted = !stopAfterRequestError;
    if (!attempted) {
      stateIssue = { dataset, reference: "request", reason: report.stop ? "Not requested after an account-level provider stop" : "Not requested after an earlier Garmin endpoint error" };
      report.issues.push(stateIssue);
    } else {
      try {
        normalized = normalize(await fetch());
      } catch (error) {
        const stop = providerStop(error, now);
        if (stop) {
          report.stop ??= stop;
          if (!dryRun) recordProviderStop(request.db, request.user.id, "sso", stop, now);
          stateIssue = recordIssue(dataset, "request", stop.message, counts, report.issues);
        } else {
          stateIssue = recordIssue(dataset, "request", genericRequestError(error), counts, report.issues);
        }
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

  if (wanted.has("activities")) await execute("activities", () => request.garmin.activities.listByDate(range.startDate, range.endDate), raw => {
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

  if (wanted.has("resting_heart_rate")) await execute("resting_heart_rate", () => request.garmin.wellness.restingHeartRate(range.startDate, range.endDate), raw => {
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

  if (wanted.has("hrv_rmssd")) await execute("hrv_rmssd", () => request.garmin.wellness.hrvRange(range.startDate, range.endDate), raw => normalizeHrvRange(raw, request.user.timezone), value => {
    if (!("metric" in value)) throw new Error("Wrong domain record type");
    return upsertImportedObservation(request.db, request.user.id, request.user.timezone, value).status;
  }, value => {
    if (!("metric" in value)) throw new Error("Wrong domain record type");
    const existing = knownObservations.find(row => row.source === "garmin" && row.sourceKey === value.sourceKey);
    return !existing ? "imported" : sameObservation(existing, value, request.user.timezone) ? "unchanged" : "updated";
  });

  if (wanted.has("sleep_duration")) await execute("sleep_duration", () => request.garmin.wellness.sleepDaily(range.startDate, range.endDate), raw => {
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

  if (wanted.has("body_weight")) await execute("body_weight", () => request.garmin.weight.list(range.startDate, range.endDate), raw => normalizeWeightRange(raw, request.user.timezone), value => {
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
  if (!dryRun && !report.stop) recordProviderAuthenticated(request.db, request.user.id, "sso", now);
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
  let combined: SyncReport | undefined;
  for (const window of chunkDateRange(range)) {
    const report = await runGarminSync({ ...options, range: window });
    if (!combined) { combined = report; continue; }
    for (const dataset of SYNC_DATASETS) {
      for (const key of Object.keys(report.datasets[dataset]) as (keyof SyncCounts)[]) {
        combined.datasets[dataset][key] += report.datasets[dataset][key];
      }
    }
    combined.issues.push(...report.issues);
    combined.stop ??= report.stop;
    if (report.stop) break;
  }
  if (!combined) throw new Error("Incremental sync produced no windows");
  combined.range = range;
  for (const dataset of SYNC_DATASETS) {
    const counts = combined.datasets[dataset];
    const stored = counts.imported + counts.updated + counts.unchanged;
    combined.outcomes[dataset] = counts.failed ? stored ? "partial" : "failed" : stored ? "complete" : "empty";
  }
  for (const key of Object.keys(combined.totals) as (keyof SyncCounts)[]) {
    combined.totals[key] = SYNC_DATASETS.reduce((sum, dataset) => sum + combined.datasets[dataset][key], 0);
  }
  return combined;
}

const DEFAULT_HISTORY_DAYS = 3650;
const DEFAULT_CHUNK_DAYS = 90;

const DATASET_LABELS: Record<SyncDataset, string> = {
  activities: "activities",
  resting_heart_rate: "resting heart rate",
  hrv_rmssd: "HRV",
  sleep_duration: "sleep",
  body_weight: "body weight",
};


/**
 * Garmin exposes no account creation date. The earliest recorded activity is the
 * provider-reported boundary; it is still an estimate of when history began.
 */
export async function discoverGarminHistoryStart(
  garmin: Pick<GarminHistoryClient, "activities">,
  today: string,
): Promise<HistoryStart> {
  const total = await garmin.activities.count();
  if (total > 0) {
    const oldest = (await garmin.activities.list({ start: total - 1, limit: 1 }))[0] as { startTimeLocal?: unknown } | undefined;
    const startDate = typeof oldest?.startTimeLocal === "string" ? oldest.startTimeLocal.slice(0, 10) : undefined;
    if (startDate && validDate(startDate) && startDate <= today) {
      return {
        startDate,
        source: "oldest-activity",
        estimated: true,
        reason: "Garmin exposes no account creation date; the earliest recorded activity bounds the import, and earlier history may exist.",
      };
    }
  }
  return {
    startDate: addDays(today, -(DEFAULT_HISTORY_DAYS - 1)),
    source: "default-horizon",
    estimated: true,
    reason: `Garmin did not report a dateable earliest activity; the import covers the default ${DEFAULT_HISTORY_DAYS / 365}-year horizon.`,
  };
}

export function chunkDateRange(range: { startDate: string; endDate: string }, maxDays = DEFAULT_CHUNK_DAYS) {
  validateRange(range);
  if (!Number.isInteger(maxDays) || maxDays < 1 || maxDays > 3660) throw new Error("maxDays must be an integer from 1 to 3660");
  const windows: { startDate: string; endDate: string }[] = [];
  for (let startDate = range.startDate; startDate <= range.endDate;) {
    const candidate = addDays(startDate, maxDays - 1);
    const endDate = candidate > range.endDate ? range.endDate : candidate;
    windows.push({ startDate, endDate });
    startDate = addDays(endDate, 1);
  }
  return windows;
}

/** Retries 429s with Retry-After, and memoizes the binding check for one run. */
function withRateLimits(
  garmin: GarminHistoryClient,
  onProgress?: (message: string) => void,
  wait: Wait = sleepMs,
): GarminHistoryClient {
  const call = <T>(work: () => Promise<T>) => retryRateLimited(work, onProgress, wait);
  let profile: Promise<{ profileId: number }> | undefined;
  return {
    profile: {
      get: () => (profile ??= call(() => garmin.profile.get()).catch(error => {
        profile = undefined;
        throw error;
      })),
    },
    activities: {
      listByDate: (start, end) => call(() => garmin.activities.listByDate(start, end)),
      count: () => call(() => garmin.activities.count()),
      list: options => call(() => garmin.activities.list(options)),
    },
    wellness: {
      restingHeartRate: (start, end) => call(() => garmin.wellness.restingHeartRate(start, end)),
      hrvRange: (start, end) => call(() => garmin.wellness.hrvRange(start, end)),
      sleepDaily: (start, end) => call(() => garmin.wellness.sleepDaily(start, end)),
    },
    weight: { list: (start, end) => call(() => garmin.weight.list(start, end)) },
  };
}

const dayCount = (startDate: string, endDate: string) => Temporal.PlainDate.from(startDate).until(endDate).days + 1;

function coveredWindows(db: FootonDb, userId: string, dataset: SyncDataset, range: { startDate: string; endDate: string }) {
  return getSyncWindows(db, userId, "garmin", dataset, range)
    .filter(window => window.status === "complete" || window.status === "empty")
    .sort((a, b) => a.startDate.localeCompare(b.startDate));
}

/** Union of overlapping queried windows, clipped to the range. */
function mergedDays(windows: { startDate: string; endDate: string }[], range: { startDate: string; endDate: string }) {
  let days = 0;
  let cursor = range.startDate;
  for (const window of windows) {
    const start = window.startDate > cursor ? window.startDate : cursor;
    if (window.endDate < start) continue;
    days += dayCount(start, window.endDate);
    cursor = addDays(window.endDate, 1);
  }
  return days;
}

function describeCoverage(db: FootonDb, userId: string, range: { startDate: string; endDate: string }) {
  return Object.fromEntries(SYNC_DATASETS.map(dataset => {
    const windows = coveredWindows(db, userId, dataset, range);
    return [dataset, {
      queriedFrom: windows[0]?.startDate ?? null,
      queriedTo: windows.at(-1)?.endDate ?? null,
      queriedDays: mergedDays(windows, range),
      windows: windows.length,
      emptyWindows: windows.filter(window => window.status === "empty").length,
    }];
  })) as Record<SyncDataset, DatasetCoverage>;
}

/** Empty windows at the start of the range are provider evidence, not proof of no data. */
function coverageLimitations(db: FootonDb, userId: string, range: { startDate: string; endDate: string }, history?: HistoryStart) {
  const notes: string[] = [];
  if (history?.estimated) notes.push(`History start ${history.startDate} is estimated. ${history.reason}`);
  for (const dataset of SYNC_DATASETS) {
    const windows = coveredWindows(db, userId, dataset, range);
    let empty = 0;
    while (empty < windows.length && windows[empty].status === "empty") empty++;
    if (!empty || empty === windows.length) continue;
    const days = windows.slice(0, empty).reduce((count, window) => count + dayCount(window.startDate, window.endDate), 0);
    notes.push(`Garmin returned no ${DATASET_LABELS[dataset]} records for ${days} queried days from ${windows[0].startDate} to ${windows[empty - 1].endDate}; that gap can be absent data or a provider retention limit.`);
  }
  return notes;
}

/**
 * Imports history in bounded windows, querying only ledger gaps per dataset so an
 * interrupted import resumes where it stopped.
 */
export async function runGarminHistorySync(options: HistoryRequest): Promise<SyncReport> {
  if (!options.user.id.trim()) throw new Error("A Footon user ID is required");
  if (!options.all && !options.range) throw new Error("Provide --all or an explicit date range");
  const now = options.now ?? new Date();
  const today = localDateAt(now, options.user.timezone);
  const dryRun = options.dryRun ?? false;
  // A known cooldown makes zero provider calls, including discovery.
  const cooldown = activeProviderStop(options.db, options.user.id, "sso", now);
  if (cooldown) {
    return {
      provider: "garmin",
      range: options.range ?? { startDate: today, endDate: today },
      dryRun,
      datasets: Object.fromEntries(SYNC_DATASETS.map(dataset => [dataset, emptyCounts()])) as Record<SyncDataset, SyncCounts>,
      outcomes: Object.fromEntries(SYNC_DATASETS.map(dataset => [dataset, "unattempted"])) as Record<SyncDataset, SyncOutcome>,
      totals: emptyCounts(),
      issues: [],
      windows: { total: 0, queried: 0, skipped: 0 },
      stop: cooldown,
    };
  }
  const garmin = withRateLimits(options.garmin, options.onProgress, options.wait);
  await requireVerifiedGarminAccount(options.db, options.user.id, garmin, now, dryRun);

  const history = options.all ? await discoverGarminHistoryStart(garmin, today).catch((error: unknown) => {
    const stop = providerStop(error, now);
    if (!stop) throw error;
    if (!dryRun) recordProviderStop(options.db, options.user.id, "sso", stop, now);
    throw new GarminProviderStopError(stop);
  }) : undefined;
  if (history) options.onProgress?.(`Garmin history boundary: ${history.startDate} (${history.source})`);
  const range = validateRange(history ? { startDate: history.startDate, endDate: today } : options.range!);
  const windows = chunkDateRange(range, options.chunkDays);
  const windowStats = { total: windows.length, queried: 0, skipped: 0 };
  const report: SyncReport = {
    provider: "garmin",
    range,
    dryRun,
    datasets: Object.fromEntries(SYNC_DATASETS.map(dataset => [dataset, emptyCounts()])) as Record<SyncDataset, SyncCounts>,
    outcomes: Object.fromEntries(SYNC_DATASETS.map(dataset => [dataset, "unattempted"])) as Record<SyncDataset, SyncOutcome>,
    totals: emptyCounts(),
    issues: [],
    ...(history ? { history } : {}),
    windows: windowStats,
  };
  const requested = new Set<SyncDataset>();

  windows: for (const [index, window] of windows.entries()) {
    let queried = false;
    for (const dataset of SYNC_DATASETS) {
      for (const gap of getUncoveredSyncRanges(getSyncWindows(options.db, options.user.id, "garmin", dataset, window), window)) {
        queried = true;
        requested.add(dataset);
        options.onProgress?.(`${DATASET_LABELS[dataset]} ${gap.startDate} to ${gap.endDate} (window ${index + 1}/${windows.length})`);
        try {
          const part = await runGarminSync({ db: options.db, user: options.user, garmin, range: gap, dryRun, now, datasets: [dataset] });
          const counts = report.datasets[dataset];
          for (const key of Object.keys(counts) as (keyof SyncCounts)[]) counts[key] += part.datasets[dataset][key];
          report.issues.push(...part.issues);
          if (part.stop) {
            report.stop = part.stop;
            windowStats.queried++;
            break windows;
          }
        } catch (error) {
          const stop = providerStop(error, now);
          if (stop) {
            report.stop = stop;
            if (!dryRun) recordProviderStop(options.db, options.user.id, "sso", stop, now);
            windowStats.queried++;
            break windows;
          }
          report.datasets[dataset].failed++;
          report.issues.push({ dataset, reference: `${gap.startDate}/${gap.endDate}`, reason: genericRequestError(error) });
        }
      }
    }
    if (queried) windowStats.queried++;
    else { windowStats.skipped++; options.onProgress?.(`window ${index + 1}/${windows.length} already covered`); }
  }

  for (const dataset of SYNC_DATASETS) {
    const counts = report.datasets[dataset];
    const stored = counts.imported + counts.updated + counts.unchanged;
    report.outcomes[dataset] = !requested.has(dataset) ? "unattempted" : counts.failed ? (stored ? "partial" : "failed") : stored ? "complete" : "empty";
    for (const key of Object.keys(report.totals) as (keyof SyncCounts)[]) report.totals[key] += counts[key];
  }
  report.coverage = describeCoverage(options.db, options.user.id, range);
  report.limitations = coverageLimitations(options.db, options.user.id, range, history);
  return report;
}
