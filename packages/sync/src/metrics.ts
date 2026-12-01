import type { Garmin } from "@footon/garmin";
import type { Athlete, FootonDb } from "@footon/storage";
import { upsertImportedObservation, type ObservationInput } from "@footon/vitals";
import { requireGarminAccount } from "./account";
import { addDays, localDateAt } from "./dates";
import { normalizeTrainingReadiness, normalizeVo2MaxRange, type Normalized } from "./normalize";
import { retryRateLimited, sleepMs, type Wait } from "./retry";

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
  const today = localDateAt(request.now ?? new Date(), request.user.timezone);
  const startDate = addDays(today, -(days - 1));
  const call = <T>(work: () => Promise<T>) => retryRateLimited(work, request.onProgress, request.wait ?? sleepMs);
  await requireGarminAccount(request.db, request.user.id, request.garmin);
  const report: MetricsReport = {
    range: { startDate, endDate: today },
    vo2max: counts(),
    training_readiness: { ...counts(), queriedDays: 0 },
    racePredictions: null,
    issues: [],
  };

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
  } catch {
    report.vo2max.failed++;
    report.issues.push({ dataset: "vo2max", reference: `${startDate}/${today}`, reason: "Garmin VO2 max request failed" });
  }

  const readinessDays = Math.min(days, READINESS_WINDOW_DAYS);
  for (let offset = readinessDays - 1; offset >= 0; offset--) {
    const date = addDays(today, -offset);
    report.training_readiness.queriedDays++;
    request.onProgress?.(`training readiness ${date}`);
    try {
      const raw = await call(() => request.garmin.training.readiness(date));
      record("training_readiness", normalizeTrainingReadiness(raw, date, request.user.timezone));
    } catch {
      report.training_readiness.failed++;
      report.issues.push({ dataset: "training_readiness", reference: `readiness:${date}`, reason: "Garmin training readiness request failed" });
    }
  }

  try { report.racePredictions = await call(() => request.garmin.training.racePredictions()); }
  catch { report.racePredictions = null; }
  return report;
}
