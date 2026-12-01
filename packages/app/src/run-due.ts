import { randomUUID } from "node:crypto";
import { GarminError } from "@footon/garmin";
import {
  claimGarmin,
  finishJob,
  getAthlete,
  getDueJob,
  getGarminClaim,
  getSyncWindows,
  getUncoveredSyncRanges,
  listDueJobs,
  pinHistoryRange,
  releaseGarmin,
  syncJobs,
  wakeDeferredGarminJobs,
  type Athlete,
  type JobKind,
  type JobOutcome,
  type SyncJob,
} from "@footon/storage";
import {
  DEFAULT_ENRICH_LIMIT,
  chunkDateRange,
  discoverGarminHistoryStart,
  enrichGarminActivities,
  GarminProviderStopError,
  providerStop,
  recordProviderStop,
  requireVerifiedGarminAccount,
  runGarminHistorySync,
  runGarminSync,
  syncGarminMetrics,
  SYNC_DATASETS,
  type GarminHistoryClient,
  type GarminEnrichClient,
  type GarminMetricsClient,
  type ProviderStop,
  type SyncReport,
  type Wait,
} from "@footon/sync";
import { GarminCapabilityError, requireGarminCapability, type AppContext } from "./garmin-capabilities";

export type ScheduleOptions = {
  /** Minutes between runs; only an explicit value creates or updates the schedule. 0 disables it. */
  incrementalMinutes?: number;
  enrichmentMinutes?: number;
  metricsMinutes?: number;
  /** Queues one finite history job; "all" discovers Garmin's boundary on the first run. */
  history?: { startDate: string; endDate: string } | "all";
};

export type RunDueOptions = {
  maxJobs?: number;
  deadline?: Date;
  onProgress?: (message: string) => void;
  /** Adapter-supplied credentials: the CLI loads the token file, tests inject fakes. */
  openClient?: (athlete: Athlete) => Promise<RunnerClient>;
  /** Test seam for provider rate-limit waits. */
  wait?: (ms: number) => Promise<void>;
  signal?: AbortSignal;
};

export type RunDueJobReport = {
  userId: string;
  kind: JobKind;
  status: JobOutcome["status"] | "skipped";
  nextDueAt?: string;
  error?: string | null;
};

export type RunDueReport = {
  startedAt: string;
  deadline: string;
  considered: number;
  jobs: RunDueJobReport[];
  stoppedBy: "deadline" | "cancelled" | null;
};

export type RunnerClient = GarminHistoryClient & GarminEnrichClient & GarminMetricsClient;

export const MAX_JOBS = 8;
/** Cooperative budget; the systemd stop limit is larger so this exits first. */
export const MAX_COOPERATIVE_MS = 8 * 60_000;
const DEFAULT_CADENCE_SECONDS: Record<JobKind, number> = { history: 0, incremental: 3600, enrichment: 3600, metrics: 6 * 3600 };
const HISTORY_SLICE_DAYS = 90;
const INCREMENTAL_DAYS = 7;
const TRANSIENT_BASE_MS = 60_000;
const TRANSIENT_MAX_MS = 60 * 60_000;
/** Auth/binding failures make no provider call; recheck hourly so a credential/bind change is picked up. */
const BLOCKED_RECHECK_MS = 60 * 60_000;
const CONTINUE_MS = 60_000;
const pause = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
class BudgetExceeded extends GarminError {
  constructor() {
    super("Footon run-due budget exhausted");
    this.name = "BudgetExceeded";
  }
}

const addDays = (date: string, days: number) => Temporal.PlainDate.from(date).add({ days }).toString();
const localToday = (ctx: AppContext, athlete: Pick<Athlete, "timezone">) =>
  Temporal.Instant.fromEpochMilliseconds(ctx.now().getTime()).toZonedDateTimeISO(athlete.timezone).toPlainDate().toString();

function validDate(value: string) {
  try { return Temporal.PlainDate.from(value).toString() === value; } catch { return false; }
}

/**
 * Every provider call checks the deadline first. An in-flight request may finish
 * after the cooperative deadline, but the claim remains held until it settles.
 */
function observing<T extends object>(target: T, canRun: () => boolean, remaining: () => number, onBudget: () => void): T {
  return new Proxy(target, {
    get(object, key, receiver) {
      const value = Reflect.get(object, key, receiver) as unknown;
      if (typeof value === "function") {
        const fn = value as (...args: unknown[]) => Promise<unknown>;
        return (...args: unknown[]) => {
          const ms = remaining();
          if (!canRun() || ms <= 0) { onBudget(); return Promise.reject(new BudgetExceeded()); }
          return new Promise<unknown>((resolve, reject) => {
            let expired = false;
            const timer = setTimeout(() => { expired = true; onBudget(); }, ms);
            let request: Promise<unknown>;
            try { request = Promise.resolve(fn.apply(object, args)); }
            catch (error) { clearTimeout(timer); reject(error instanceof Error ? error : new Error("Garmin request failed")); return; }
            request.then(
              result => { clearTimeout(timer); if (expired) reject(new BudgetExceeded()); else resolve(result); },
              error => { clearTimeout(timer); reject(error instanceof Error ? error : new Error("Garmin request failed")); },
            );
          });
        };
      }
      return value !== null && typeof value === "object" ? observing(value, canRun, remaining, onBudget) : value;
    },
  });
}

/** Round-robin by athlete: every due athlete gets a turn before a second job for one athlete. */
function interleave(jobs: SyncJob[]) {
  const byAthlete = new Map<string, SyncJob[]>();
  for (const job of jobs) {
    const list = byAthlete.get(job.userId);
    if (list) list.push(job); else byAthlete.set(job.userId, [job]);
  }
  const rounds = Math.max(0, ...Array.from(byAthlete.values(), list => list.length));
  const ordered: SyncJob[] = [];
  for (let round = 0; round < rounds; round++) {
    for (const list of byAthlete.values()) {
      const job = list[round];
      if (job) ordered.push(job);
    }
  }
  return ordered;
}

function retryDelay(job: SyncJob) {
  const previous = job.lastOutcome === "failed" && job.lastAttemptAt
    ? Date.parse(job.nextDueAt) - Date.parse(job.lastAttemptAt)
    : Number.NaN;
  if (!Number.isFinite(previous) || previous <= 0) return TRANSIENT_BASE_MS;
  return Math.min(Math.max(previous * 2, TRANSIENT_BASE_MS), TRANSIENT_MAX_MS);
}

const retryDue = (job: SyncJob, now: Date) => new Date(now.getTime() + retryDelay(job)).toISOString();

function cadenceDue(job: SyncJob, now: Date) {
  const seconds = job.cadenceSeconds ?? DEFAULT_CADENCE_SECONDS[job.kind];
  return new Date(now.getTime() + Math.max(seconds, 1) * 1000).toISOString();
}

function stopOutcome(stop: ProviderStop, job: SyncJob, now: Date): JobOutcome {
  const next = stop.kind === "throttle" && stop.retryAfter
    ? stop.retryAfter
    : stop.kind === "transient" ? retryDue(job, now) : new Date(now.getTime() + BLOCKED_RECHECK_MS).toISOString();
  return { status: "deferred", deferredBy: stop.kind, nextDueAt: next, error: stop.message };
}

function persistObservedStop(ctx: AppContext, job: SyncJob, error: unknown, stop: ProviderStop, now: Date) {
  if (error instanceof GarminProviderStopError) return;
  if (job.method === "sso" || job.method === "personal") {
    recordProviderStop(ctx.db, job.userId, job.method, stop, now);
  }
}

function syncOutcome(job: SyncJob, report: SyncReport, now: Date): JobOutcome {
  if (report.stop) return stopOutcome(report.stop, job, now);
  const stored = report.totals.imported + report.totals.updated + report.totals.unchanged;
  if (report.totals.failed) {
    return stored
      ? { status: "partial", nextDueAt: retryDue(job, now), error: "Some Garmin datasets failed; details were omitted" }
      : { status: "failed", nextDueAt: retryDue(job, now), error: "Garmin sync failed; details were omitted" };
  }
  return { status: stored ? "complete" : "empty", nextDueAt: cadenceDue(job, now), error: null };
}

async function historyOutcome(
  ctx: AppContext, job: SyncJob, athlete: Athlete, garmin: RunnerClient, options: RunDueOptions,
  wait: Wait, owner: string, now: Date,
): Promise<JobOutcome> {
  const today = localToday(ctx, athlete);
  let range: { startDate: string; endDate: string };
  if (job.historyStart && job.historyEnd) range = { startDate: job.historyStart, endDate: job.historyEnd };
  else {
    await requireVerifiedGarminAccount(ctx.db, athlete.id, garmin, now);
    const discovered = await discoverGarminHistoryStart(garmin, today);
    const pinned = pinHistoryRange(ctx.db, {
      userId: job.userId, provider: job.provider, method: job.method, kind: job.kind,
    }, owner, { startDate: discovered.startDate, endDate: today });
    if (!pinned?.historyStart || !pinned.historyEnd) throw new Error("History range could not be pinned under the current athlete claim");
    job.historyStart = pinned.historyStart;
    job.historyEnd = pinned.historyEnd;
    range = { startDate: pinned.historyStart, endDate: pinned.historyEnd };
  }
  const windows = chunkDateRange(range, HISTORY_SLICE_DAYS);
  const covers = (window: { startDate: string; endDate: string }) => SYNC_DATASETS.some(dataset =>
    getUncoveredSyncRanges(getSyncWindows(ctx.db, athlete.id, "garmin", dataset, window), window).length > 0);
  const index = windows.findIndex(covers);
  if (index < 0) return { status: "complete", nextDueAt: now.toISOString(), error: null };

  const report = await runGarminHistorySync({
    db: ctx.db, user: athlete, garmin, range: windows[index], now, onProgress: options.onProgress, wait,
  });
  if (report.stop) return stopOutcome(report.stop, job, now);
  const stored = report.totals.imported + report.totals.updated + report.totals.unchanged;
  if (covers(windows[index])) {
    return {
      status: stored ? "partial" : report.totals.failed ? "failed" : "partial",
      nextDueAt: retryDue(job, now),
      error: "Garmin history slice remains uncovered; details were omitted",
    };
  }
  // One bounded window per invocation; coverage decides where the next one resumes.
  return index === windows.length - 1
    ? { status: "complete", nextDueAt: now.toISOString(), error: null }
    : { status: "partial", nextDueAt: new Date(now.getTime() + 1000).toISOString(), error: null };
}

async function executeJob(
  ctx: AppContext, job: SyncJob, athlete: Athlete, options: RunDueOptions,
  canRun: () => boolean, remaining: () => number, owner: string,
): Promise<JobOutcome> {
  const method = job.method === "personal" ? "personal" : "sso";
  const now = ctx.now();
  let exceeded = false;
  try {
    try { requireGarminCapability(ctx, athlete.id, method, job.kind); }
    catch (error) {
      if (error instanceof GarminProviderStopError) throw error;
      if (error instanceof GarminCapabilityError && error.reason === "configuration") {
        throw new GarminProviderStopError({ kind: "auth", message: "Garmin credentials are not configured; authenticate this athlete", retryAfter: null });
      }
      throw error;
    }
    if (!options.openClient) throw new Error("runDueSync needs a Garmin client factory");
    const garmin = observing(await options.openClient(athlete), canRun, remaining, () => { exceeded = true; });
    // A rate-limit wait that cannot finish inside the budget defers instead of sleeping past it.
    const wait = async (ms: number, rateLimited = false) => {
      if (!canRun() || remaining() <= ms) {
        if (rateLimited) {
          const now = ctx.now();
          const stop = { kind: "throttle", message: "Garmin is rate limiting this account; provider calls are deferred", retryAfter: new Date(now.getTime() + ms).toISOString() } as const;
          recordProviderStop(ctx.db, job.userId, method, stop, now);
          throw new GarminProviderStopError(stop);
        }
        exceeded = true;
        throw new BudgetExceeded();
      }
      await (options.wait ?? pause)(ms);
    };
    let outcome: JobOutcome;
    if (job.kind === "history") outcome = await historyOutcome(ctx, job, athlete, garmin, options, wait, owner, now);
    else if (job.kind === "enrichment") {
      const report = await enrichGarminActivities({
        db: ctx.db, user: athlete, garmin, limit: DEFAULT_ENRICH_LIMIT, now, onProgress: options.onProgress, wait,
      });
      if (report.stop) outcome = stopOutcome(report.stop, job, now);
      else if (report.status === "deferred") {
        outcome = { status: "deferred", nextDueAt: report.deferredUntil ?? new Date(now.getTime() + 15 * 60_000).toISOString(), error: "Garmin enrichment is deferred by a cooldown" };
      } else if (report.status === "complete") outcome = { status: "complete", nextDueAt: cadenceDue(job, now), error: null };
      else {
        outcome = {
          status: report.status,
          nextDueAt: report.status === "failed" ? retryDue(job, now) : new Date(now.getTime() + CONTINUE_MS).toISOString(),
          error: report.status === "failed" ? "Garmin enrichment failed; details were omitted" : null,
        };
      }
    } else if (job.kind === "metrics") {
      const report = await syncGarminMetrics({ db: ctx.db, user: athlete, garmin, days: 7, now, onProgress: options.onProgress, wait });
      if (report.stop) outcome = stopOutcome(report.stop, job, now);
      else {
        const stored = [report.vo2max, report.training_readiness].reduce((sum, counts) => sum + counts.imported + counts.updated + counts.unchanged, 0);
        const failed = report.vo2max.failed + report.training_readiness.failed;
        outcome = failed
          ? { status: stored ? "partial" : "failed", nextDueAt: retryDue(job, now), error: "Some Garmin metrics failed; details were omitted" }
          : { status: stored ? "complete" : "empty", nextDueAt: cadenceDue(job, now), error: null };
      }
    } else {
      const today = localToday(ctx, athlete);
      // Historical gaps belong to the history job. Recurring polls cover recent days only.
      const startDate = addDays(today, -(INCREMENTAL_DAYS - 1));
      const report = await runGarminSync({ db: ctx.db, user: athlete, garmin, range: { startDate, endDate: today }, now });
      outcome = syncOutcome(job, report, now);
    }
    if (exceeded && !outcome.deferredBy) return { status: "deferred", deferredBy: "budget", nextDueAt: now.toISOString(), error: "Run budget exhausted; work resumes next tick" };
    return outcome;
  } catch (error) {
    const stop = providerStop(error, ctx.now());
    if (stop) {
      persistObservedStop(ctx, job, error, stop, ctx.now());
      return stopOutcome(stop, job, ctx.now());
    }
    if (exceeded || error instanceof BudgetExceeded) {
      return { status: "deferred", deferredBy: "budget", nextDueAt: now.toISOString(), error: "Run budget exhausted; work resumes next tick" };
    }
    return { status: "failed", nextDueAt: retryDue(job, now), error: "Garmin job failed; details were omitted" };
  }
}

/** Runs due jobs one at a time: claim, bounded work, finish, release. */
export async function runDueSync(ctx: AppContext, options: RunDueOptions = {}): Promise<RunDueReport> {
  const startedAt = ctx.now();
  const maxJobs = Math.min(MAX_JOBS, Math.max(0, options.maxJobs ?? MAX_JOBS));
  const deadline = new Date(Math.min(
    options.deadline?.getTime() ?? Number.POSITIVE_INFINITY,
    startedAt.getTime() + MAX_COOPERATIVE_MS,
  ));
  const canRun = () => !options.signal?.aborted && ctx.now().getTime() < deadline.getTime();
  const remaining = () => deadline.getTime() - ctx.now().getTime();
  const due = interleave(listDueJobs(ctx.db, startedAt, Math.max(maxJobs, 1) * 16));
  const jobs: RunDueJobReport[] = [];
  let stoppedBy: RunDueReport["stoppedBy"] = null;

  for (const candidate of due) {
    if (jobs.length >= maxJobs) break;
    if (!canRun()) { stoppedBy = options.signal?.aborted ? "cancelled" : "deadline"; break; }
    const { userId, kind } = candidate;
    if (!getAthlete(ctx.db, userId)) continue;
    const owner = randomUUID();
    if (!claimGarmin(ctx.db, userId, owner)) {
      jobs.push({ userId, kind, status: "skipped", error: "Another process holds this athlete's Garmin claim" });
      continue;
    }
    try {
      const job = getDueJob(ctx.db, candidate, ctx.now());
      const athlete = getAthlete(ctx.db, userId);
      if (!job || !athlete) continue;
      const outcome = await executeJob(ctx, job, athlete, options, canRun, remaining, owner);
      const persisted = finishJob(ctx.db, job, owner, outcome, ctx.now());
      jobs.push({
        userId, kind, status: persisted ? outcome.status : "skipped",
        nextDueAt: outcome.nextDueAt, error: persisted ? outcome.error ?? null : "Athlete claim or job changed before completion",
      });
    } finally { releaseGarmin(ctx.db, userId, owner); }
  }
  return { startedAt: startedAt.toISOString(), deadline: deadline.toISOString(), considered: due.length, jobs, stoppedBy };
}

/** Resumes deferred jobs after the operator successfully repairs SSO credentials or binding. */
export function resumeDeferredGarminJobs(ctx: AppContext, athleteId: string) {
  return wakeDeferredGarminJobs(ctx.db, athleteId, ctx.now());
}

function minutes(value: number) {
  if (!Number.isInteger(value) || value < 0 || value > 10_080) throw new Error("Sync cadence must be an integer number of minutes from 0 to 10080");
  return value;
}

/** Opts one athlete into only the explicitly selected recurring jobs; history is queued once. */
export function configureSyncSchedule(ctx: AppContext, athleteId: string, options: ScheduleOptions = {}) {
  if (!getAthlete(ctx.db, athleteId)) throw new Error(`Unknown athlete ${athleteId}`);
  const at = ctx.now().toISOString();
  const schedules: Array<[Exclude<JobKind, "history">, number]> = [];
  if (options.incrementalMinutes !== undefined) schedules.push(["incremental", minutes(options.incrementalMinutes)]);
  if (options.enrichmentMinutes !== undefined) schedules.push(["enrichment", minutes(options.enrichmentMinutes)]);
  if (options.metricsMinutes !== undefined) schedules.push(["metrics", minutes(options.metricsMinutes)]);
  if (!schedules.length && !options.history) throw new Error("Specify a cadence or a history range");
  if (options.history && options.history !== "all"
    && (!validDate(options.history.startDate) || !validDate(options.history.endDate) || options.history.startDate > options.history.endDate)) {
    throw new Error("History dates must use a valid ordered YYYY-MM-DD range");
  }
  ctx.db.transaction(tx => {
    if (getGarminClaim(tx, athleteId)?.pidStatus === "present_or_unverifiable") {
      throw new Error("Another Footon Garmin command is running for this athlete; retry when it finishes");
    }
    for (const [kind, cadenceMinutes] of schedules) {
      const enabled = cadenceMinutes > 0;
      const shared = { enabled, cadenceSeconds: enabled ? cadenceMinutes * 60 : null, updatedAt: at };
      tx.insert(syncJobs).values({
        userId: athleteId, provider: "garmin", method: "sso", kind, nextDueAt: at, createdAt: at, ...shared,
      }).onConflictDoUpdate({
        target: [syncJobs.userId, syncJobs.provider, syncJobs.method, syncJobs.kind],
        set: shared,
      }).run();
    }
    if (options.history) {
      const range = options.history === "all" ? { historyStart: null, historyEnd: null } : { historyStart: options.history.startDate, historyEnd: options.history.endDate };
      tx.insert(syncJobs).values({
        userId: athleteId, provider: "garmin", method: "sso", kind: "history", enabled: true,
        cadenceSeconds: null, nextDueAt: at, createdAt: at, updatedAt: at, ...range,
      }).onConflictDoUpdate({
        target: [syncJobs.userId, syncJobs.provider, syncJobs.method, syncJobs.kind],
        set: { enabled: true, cadenceSeconds: null, nextDueAt: at, updatedAt: at, lastOutcome: null, lastError: null, lastAttemptAt: null, lastSuccessAt: null, ...range },
      }).run();
    }
  }, { behavior: "immediate" });
  return { athleteId, enabled: schedules.filter(([, cadenceMinutes]) => cadenceMinutes > 0).map(([kind]) => kind), historyQueued: !!options.history };
}
