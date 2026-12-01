import type { Garmin } from "@footon/garmin";
import type { Athlete, FootonDb } from "@footon/storage";
import { upsertImportedObservation, type ObservationInput } from "@footon/vitals";
import { addDays, localDateAt } from "./dates";
import { normalizeTrainingReadiness, normalizeVo2MaxRange, type Normalized } from "./normalize";
import {
  activeProviderStop,
  providerStop,
  recordProviderAuthenticated,
  recordProviderStop,
  requireVerifiedGarminAccount,
  retryRateLimited,
  sleepMs,
  type ProviderStop,
  type Wait,
} from "./retry";

export type GarminMetricsClient = {
  profile: { get(): Promise<{ profileId: number }> };
  training: Pick<Garmin["training"], "maxMetricsRange" | "readiness" | "racePredictions">;
};

export type MetricsCounts = { imported: number; updated: number; unchanged: number; skipped: number; failed: number };
export type MetricsReport = {
  range: { startDate: string; endDate: string };
  vo2max: MetricsCounts;
  training_readiness: MetricsCounts & { queriedDays: number };
  racePredictions: unknown;
  issues: { dataset: "vo2max" | "training_readiness"; reference: string; reason: string }[];
  /** An account-level provider outcome that stopped this run; dataset outcomes stay separate. */
  stop?: ProviderStop;
};

export type MetricsRequest = {
  db: FootonDb;
  user: Pick<Athlete, "id" | "timezone">;
  garmin: GarminMetricsClient;
  /** VO2 max covers the whole range in one request; readiness is capped at the most recent 14 days. */
  days?: number;
  now?: Date;
  onProgress?: (message: string) => void;
  wait?: Wait;
};

const counts = (): MetricsCounts => ({ imported: 0, updated: 0, unchanged: 0, skipped: 0, failed: 0 });
const READINESS_WINDOW_DAYS = 14;
const MAX_DAYS = 3650;

export async function syncGarminMetrics(request: MetricsRequest): Promise<MetricsReport> {
  if (!request.user.id.trim()) throw new Error("A Footon user ID is required");
  const days = request.days ?? 7;
  if (!Number.isInteger(days) || days < 1 || days > MAX_DAYS) throw new Error(`days must be an integer from 1 to ${MAX_DAYS}`);
  const now = request.now ?? new Date();
  const today = localDateAt(now, request.user.timezone);
  const startDate = addDays(today, -(days - 1));
  const call = <T>(work: () => Promise<T>) => retryRateLimited(work, request.onProgress, request.wait ?? sleepMs);
  const report: MetricsReport = {
    range: { startDate, endDate: today },
    vo2max: counts(),
    training_readiness: { ...counts(), queriedDays: 0 },
    racePredictions: null,
    issues: [],
  };
  const cooldown = activeProviderStop(request.db, request.user.id, "sso", now);
  if (cooldown) { report.stop = cooldown; return report; }
  await requireVerifiedGarminAccount(request.db, request.user.id, request.garmin, now);

  const record = (dataset: "vo2max" | "training_readiness", normalized: Normalized<ObservationInput> | undefined) => {
    const bucket: MetricsCounts = report[dataset];
    if (!normalized) { bucket.skipped++; return; }
    if (normalized.status === "ready") {
      try { bucket[upsertImportedObservation(request.db, request.user.id, request.user.timezone, normalized.value).status]++; }
      catch { bucket.failed++; report.issues.push({ dataset, reference: normalized.reference, reason: "Measurement failed Vitals validation" }); }
      return;
    }
    if (normalized.status === "skipped") bucket.skipped++;
    else { bucket.failed++; report.issues.push({ dataset, reference: normalized.reference, reason: normalized.reason }); }
  };

  request.onProgress?.(`VO2 max ${startDate} to ${today}`);
  try {
    const raw = await call(() => request.garmin.training.maxMetricsRange(startDate, today));
    for (const item of normalizeVo2MaxRange(raw, request.user.timezone)) record("vo2max", item);
  } catch (error) {
    const stop = providerStop(error, now);
    if (stop) {
      report.stop = stop;
      recordProviderStop(request.db, request.user.id, "sso", stop, now);
    }
    report.vo2max.failed++;
    report.issues.push({ dataset: "vo2max", reference: `${startDate}/${today}`, reason: stop?.message ?? "Garmin VO2 max request failed" });
  }

  const readinessDays = Math.min(days, READINESS_WINDOW_DAYS);
  for (let offset = readinessDays - 1; offset >= 0 && !report.stop; offset--) {
    const date = addDays(today, -offset);
    report.training_readiness.queriedDays++;
    request.onProgress?.(`training readiness ${date}`);
    try {
      const raw = await call(() => request.garmin.training.readiness(date));
      record("training_readiness", normalizeTrainingReadiness(raw, date, request.user.timezone));
    } catch (error) {
      const stop = providerStop(error, now);
      if (stop) {
        report.stop = stop;
        recordProviderStop(request.db, request.user.id, "sso", stop, now);
      }
      report.training_readiness.failed++;
      report.issues.push({ dataset: "training_readiness", reference: `readiness:${date}`, reason: stop?.message ?? "Garmin training readiness request failed" });
    }
  }

  if (!report.stop) {
    try { report.racePredictions = await call(() => request.garmin.training.racePredictions()); }
    catch (error) {
      report.racePredictions = null;
      const stop = providerStop(error, now);
      if (stop) {
        report.stop = stop;
        recordProviderStop(request.db, request.user.id, "sso", stop, now);
      }
    }
    if (!report.stop) recordProviderAuthenticated(request.db, request.user.id, "sso", now);
  }
  return report;
}
