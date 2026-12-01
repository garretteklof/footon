import { getGarminClaim, getSyncFreshness, listAthletes, listGarminJobs, type SyncJob } from "@footon/storage";
import { getGarminEnrichment, SYNC_DATASETS } from "@footon/sync";
import { garminCapabilities, type AppContext, type GarminCapability, type GarminOperation } from "./garmin-capabilities";

type SyncDataset = typeof SYNC_DATASETS[number];

const IMPORT_OPERATIONS = new Set<GarminOperation>(["history", "incremental", "enrichment", "metrics"]);
const COVERAGE_NOTE = "Coverage is queried dates in the last 7 days, not device or provider completeness.";

export type SyncOperationState =
  | "unsupported"
  | "not_configured"
  | "disabled"
  | "blocked"
  | "deferred"
  | "failed"
  | "partial"
  | "never_attempted"
  | "due"
  | "scheduled"
  | "complete";

export type SyncBlockedReason =
  | "unsupported"
  | "not_configured"
  | "disabled"
  | "auth_failed"
  | "binding_failed"
  | "rate_limited"
  | "not_bound"
  | "deferred"
  | "last_failure";

export type SyncOperationStatus = {
  method: GarminCapability["method"];
  operation: GarminOperation;
  supported: boolean;
  configured: boolean;
  /** absent, present but unverified, verified, or rejected and needing replacement. */
  credential: "absent" | "unverified" | "verified" | "stale";
  auth: GarminCapability["auth"];
  binding: GarminCapability["binding"];
  cooldownUntil: string | null;
  lastCheckedAt: string | null;
  lastAttemptAt: string | null;
  lastSuccessAt: string | null;
  nextDueAt: string | null;
  due: boolean;
  state: SyncOperationState;
  blockedReason: SyncBlockedReason | null;
};

export type SyncScheduleStatus = {
  method: string;
  kind: string;
  enabled: boolean;
  cadenceSeconds: number | null;
  nextDueAt: string;
  due: boolean;
  lastAttemptAt: string | null;
  lastSuccessAt: string | null;
  lastOutcome: string | null;
  hasError: boolean;
  historyRange: { startDate: string | null; endDate: string | null } | null;
};

export type SyncCoverageStatus = {
  status: string;
  /** At least one window was attempted, whether or not records were returned. */
  observed: boolean;
  /** Queried and deliberately empty, distinct from no observation at all. */
  emptyObservation: boolean;
  complete: boolean;
  partial: boolean;
  latestWindow: { startDate: string; endDate: string } | null;
  lastAttemptAt: string | null;
  uncovered: { startDate: string; endDate: string }[];
};

export type SyncAthleteStatus = {
  athlete: { id: string; name: string; timezone: string };
  operations: SyncOperationStatus[];
  claim: { pid: number; acquiredAt: string; pidStatus: "present_or_unverifiable" | "dead" } | null;
  schedule: SyncScheduleStatus[];
  enrichment: {
    backlog: number;
    status: string;
    lastAttemptAt: string | null;
    deferredUntil: string | null;
    hasError: boolean;
  };
  coverage: { note: string; range: { startDate: string; endDate: string }; datasets: Record<SyncDataset, SyncCoverageStatus> };
  backlog: { uncoveredDatasetDays: number; enrichment: number };
};

export type SyncStatus = {
  generatedAt: string;
  offline: true;
  coverageNote: string;
  athletes: SyncAthleteStatus[];
};

function credentialLabel(capability: GarminCapability): SyncOperationStatus["credential"] {
  if (!capability.configured) return "absent";
  if (capability.operation !== "auth" && capability.auth === "auth_failed") return "stale";
  if (capability.auth === "authenticated") return "verified";
  return "unverified";
}

function operationState(
  capability: GarminCapability,
  job: SyncJob | undefined,
  enrichmentDeferredUntil: string | null,
  now: string,
): { state: SyncOperationState; blockedReason: SyncBlockedReason | null } {
  if (!capability.supported) return { state: "unsupported", blockedReason: "unsupported" };
  if (capability.operation !== "auth" && !capability.configured) return { state: "not_configured", blockedReason: "not_configured" };
  if (capability.cooldownUntil) return { state: "deferred", blockedReason: "rate_limited" };
  if (capability.operation === "enrichment" && enrichmentDeferredUntil && enrichmentDeferredUntil > now) {
    return { state: "deferred", blockedReason: "deferred" };
  }
  if (capability.operation !== "auth" && capability.auth === "auth_failed") return { state: "blocked", blockedReason: "auth_failed" };
  if (capability.operation !== "auth" && capability.operation !== "bind" && capability.auth === "binding_failed") return { state: "blocked", blockedReason: "binding_failed" };
  if (capability.method === "sso" && IMPORT_OPERATIONS.has(capability.operation) && capability.binding !== "bound") {
    return { state: "blocked", blockedReason: "not_bound" };
  }
  if (!job) {
    if (capability.operation === "bind") {
      return capability.binding === "bound" ? { state: "complete", blockedReason: null } : { state: "never_attempted", blockedReason: null };
    }
    if (IMPORT_OPERATIONS.has(capability.operation)) return { state: "never_attempted", blockedReason: null };
    if (capability.auth === "authenticated") return { state: "complete", blockedReason: null };
    if (capability.auth === "transient_failed") return { state: "failed", blockedReason: null };
    return { state: "never_attempted", blockedReason: null };
  }
  if (job.kind === "history" && (job.lastOutcome === "complete" || job.lastOutcome === "empty")) {
    return job.enabled && job.nextDueAt <= now
      ? { state: "due", blockedReason: null }
      : { state: "complete", blockedReason: null };
  }
  if (!job.enabled) return { state: "disabled", blockedReason: "disabled" };
  if (job.lastOutcome === "deferred" && job.nextDueAt > now) return { state: "deferred", blockedReason: "deferred" };
  if (job.lastOutcome === "failed") return { state: "failed", blockedReason: "last_failure" };
  if (!job.lastAttemptAt) return { state: job.kind === "history" && job.nextDueAt <= now ? "due" : "never_attempted", blockedReason: null };
  if (job.lastOutcome === "partial") return { state: "partial", blockedReason: null };
  if (job.nextDueAt <= now) return { state: "due", blockedReason: null };
  return { state: "scheduled", blockedReason: null };
}

function coverageFor(db: AppContext["db"], athleteId: string, range: { startDate: string; endDate: string }) {
  const datasets = {} as Record<SyncDataset, SyncCoverageStatus>;
  let uncoveredDatasetDays = 0;
  for (const dataset of SYNC_DATASETS) {
    const freshness = getSyncFreshness(db, athleteId, "garmin", dataset, range);
    const observed = freshness.status !== "unattempted";
    const uncoveredDays = freshness.uncovered.reduce((total, gap) => {
      const days = Temporal.PlainDate.from(gap.startDate).until(gap.endDate).days + 1;
      return total + Math.max(0, days);
    }, 0);
    uncoveredDatasetDays += uncoveredDays;
    datasets[dataset] = {
      status: freshness.status,
      observed,
      emptyObservation: freshness.status === "empty",
      complete: freshness.uncovered.length === 0,
      partial: observed && freshness.uncovered.length > 0,
      latestWindow: freshness.latestWindow,
      lastAttemptAt: freshness.lastAttemptAt,
      uncovered: freshness.uncovered,
    };
  }
  return { datasets, uncoveredDatasetDays };
}

/** Offline status for one athlete or all athletes; reads SQLite and credential file metadata only. */
export function getSyncStatus(ctx: AppContext, options: { athleteId?: string } = {}): SyncStatus {
  const athletes = listAthletes(ctx.db);
  const selected = options.athleteId ? athletes.filter(athlete => athlete.id === options.athleteId) : athletes;
  if (options.athleteId && !selected.length) throw new Error(`Unknown athlete ${options.athleteId}`);
  const now = ctx.now();
  const nowIso = now.toISOString();

  return {
    generatedAt: nowIso,
    offline: true,
    coverageNote: COVERAGE_NOTE,
    athletes: selected.map(athlete => {
      const today = Temporal.Instant.fromEpochMilliseconds(now.getTime()).toZonedDateTimeISO(athlete.timezone).toPlainDate();
      const range = { startDate: today.subtract({ days: 6 }).toString(), endDate: today.toString() };
      const jobs = listGarminJobs(ctx.db, athlete.id);
      const claim = getGarminClaim(ctx.db, athlete.id);
      const enrichment = getGarminEnrichment(ctx.db, athlete.id);
      const enrichmentDeferredUntil = enrichment.deferredUntil && enrichment.deferredUntil > nowIso ? enrichment.deferredUntil : null;
      const coverage = coverageFor(ctx.db, athlete.id, range);

      const operations = garminCapabilities(ctx, athlete.id).map(capability => {
        const job = jobs.find(item => item.method === capability.method && item.kind === capability.operation);
        const { state, blockedReason } = operationState(capability, job, enrichmentDeferredUntil, nowIso);
        const checked = capability.operation === "auth" || capability.operation === "probe";
        return {
          method: capability.method,
          operation: capability.operation,
          supported: capability.supported,
          configured: capability.configured,
          credential: credentialLabel(capability),
          auth: capability.auth,
          binding: capability.binding,
          cooldownUntil: capability.cooldownUntil,
          lastCheckedAt: capability.lastCheckedAt,
          lastAttemptAt: job?.lastAttemptAt ?? (capability.operation === "enrichment" && capability.method === "sso" ? enrichment.lastAttemptAt : checked ? capability.lastCheckedAt : null),
          lastSuccessAt: job?.lastSuccessAt ?? (checked && capability.auth === "authenticated" ? capability.lastCheckedAt : null),
          nextDueAt: job?.nextDueAt ?? null,
          due: !!job?.enabled && job.nextDueAt <= nowIso,
          state,
          blockedReason,
        };
      });

      const schedule = jobs.map(job => ({
        method: job.method,
        kind: job.kind,
        enabled: job.enabled,
        cadenceSeconds: job.cadenceSeconds,
        nextDueAt: job.nextDueAt,
        due: job.enabled && job.nextDueAt <= nowIso,
        lastAttemptAt: job.lastAttemptAt,
        lastSuccessAt: job.lastSuccessAt,
        lastOutcome: job.lastOutcome,
        hasError: job.lastError !== null,
        historyRange: job.historyStart || job.historyEnd
          ? { startDate: job.historyStart, endDate: job.historyEnd }
          : null,
      }));

      return {
        athlete,
        operations,
        claim: claim ? { pid: claim.pid, acquiredAt: claim.acquiredAt, pidStatus: claim.pidStatus } : null,
        schedule,
        enrichment: {
          backlog: enrichment.backlog,
          status: enrichment.status,
          lastAttemptAt: enrichment.lastAttemptAt,
          deferredUntil: enrichment.deferredUntil,
          hasError: enrichment.lastError !== null,
        },
        coverage: { note: COVERAGE_NOTE, range, datasets: coverage.datasets },
        backlog: { uncoveredDatasetDays: coverage.uncoveredDatasetDays, enrichment: enrichment.backlog },
      };
    }),
  };
}
