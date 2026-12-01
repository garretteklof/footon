import {
  countActivitiesAwaitingDetail,
  getActivitiesAwaitingDetail,
  saveActivityDetail,
  type ActivityDetailInput,
  type ActivityLap,
} from "@footon/blocks";
import type { Garmin } from "@footon/garmin";
import { and, eq } from "drizzle-orm";
import { syncState, type Athlete, type FootonDb, type SyncOutcome } from "@footon/storage";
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

export type GarminEnrichClient = {
  profile: {
    get(): Promise<{ profileId: number }>;
    measurementSystem(): Promise<string | undefined>;
  };
  activities: Pick<Garmin["activities"], "splits" | "heartRateInTimezones" | "powerInTimezones" | "weather">;
};

export type EnrichmentIssue = { activityId: string; reason: string };
export type EnrichmentReport = {
  requested: number;
  enriched: number;
  failed: number;
  /** Queued activities left untouched because a throttle cooldown was active. */
  deferred: number;
  remaining: number;
  status: "complete" | "partial" | "failed" | "deferred";
  deferredUntil: string | null;
  issues: EnrichmentIssue[];
  /** An account-level provider outcome that stopped this run; record outcomes stay separate. */
  stop?: ProviderStop;
};

export type EnrichmentRequest = {
  db: FootonDb;
  user: Pick<Athlete, "id" | "timezone">;
  garmin: GarminEnrichClient;
  /** Newest activities first; the queue is bounded per run. */
  limit?: number;
  range?: { startDate: string; endDate: string };
  onProgress?: (message: string) => void;
  wait?: Wait;
  /** Delay between provider requests; keeps unattended runs polite. */
  paceMs?: number;
  now?: Date;
};

export const DEFAULT_ENRICH_LIMIT = 25;
export const MAX_ENRICH_LIMIT = 200;
const DEFAULT_PACE_MS = 400;
/** Cooldown after a throttle that outlived the retry budget. */
const MIN_DEFER_MS = 60_000;
const DEFAULT_DEFER_MS = 15 * 60_000;
const ENRICHMENT_DATASET = "activity_detail";
const MPH_TO_KPH = 1.609344;

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function finite(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function rounded(value: unknown, digits: number): number | undefined {
  const number = finite(value);
  return number === undefined ? undefined : Math.round(number * 10 ** digits) / 10 ** digits;
}

function heartRate(value: unknown): number | undefined {
  const number = rounded(value, 0);
  return number !== undefined && number >= 1 && number <= 250 ? number : undefined;
}

function normalizeLaps(raw: unknown): ActivityLap[] {
  const laps = object(raw)?.lapDTOs;
  if (!Array.isArray(laps)) return [];
  return laps.flatMap((entry, index) => {
    const lap = object(entry);
    const distanceMeters = finite(lap?.distance);
    const durationSeconds = finite(lap?.duration);
    if (!lap || distanceMeters === undefined || durationSeconds === undefined) return [];
    return [{
      index: index + 1,
      distanceMeters,
      durationSeconds: Math.round(durationSeconds),
      ...(rounded(lap.movingDuration, 0) === undefined ? {} : { movingDurationSeconds: Math.round(lap.movingDuration as number) }),
      ...(heartRate(lap.averageHR) === undefined ? {} : { averageHeartRateBpm: heartRate(lap.averageHR)! }),
      ...(heartRate(lap.maxHR) === undefined ? {} : { maxHeartRateBpm: heartRate(lap.maxHR)! }),
      ...(rounded(lap.elevationGain, 1) === undefined ? {} : { elevationGainMeters: rounded(lap.elevationGain, 1)! }),
      ...(rounded(lap.calories, 0) === undefined ? {} : { calories: Math.round(lap.calories as number) }),
      ...(rounded(lap.averageRunCadence, 0) === undefined ? {} : { averageCadence: rounded(lap.averageRunCadence, 0)! }),
      ...(rounded(lap.averagePower, 0) === undefined ? {} : { averagePowerWatts: Math.round(lap.averagePower as number) }),
      ...(rounded(lap.maxPower, 0) === undefined ? {} : { maxPowerWatts: Math.round(lap.maxPower as number) }),
    }];
  });
}

function normalizeZones(raw: unknown) {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap(entry => {
    const zone = object(entry);
    const zoneNumber = rounded(zone?.zoneNumber, 0);
    const seconds = rounded(zone?.secsInZone, 0);
    if (!zone || zoneNumber === undefined || seconds === undefined) return [];
    const lowBoundary = rounded(zone.zoneLowBoundary, 0);
    return [{ zone: zoneNumber, seconds, ...(lowBoundary === undefined ? {} : { lowBoundary }) }];
  });
}

/** Garmin sends weather in the account's measurement system and does not label it. */
function normalizeWeather(raw: unknown, measurementSystem: string | undefined) {
  const weather = object(raw);
  const temperature = finite(weather?.temp);
  if (!weather || temperature === undefined) return null;
  const imperial = measurementSystem === "statute_us" || measurementSystem === "statute_uk";
  const metric = measurementSystem === "metric";
  if (!imperial && !metric) return null;
  const temp = (value: number) => rounded(imperial ? (value - 32) * 5 / 9 : value, 1)!;
  const speed = (value: unknown) => {
    const number = finite(value);
    return number === undefined ? undefined : rounded(imperial ? number * MPH_TO_KPH : number, 1);
  };
  const apparent = finite(weather.apparentTemp);
  const dewPoint = finite(weather.dewPoint);
  const windSpeed = speed(weather.windSpeed);
  const windGust = speed(weather.windGust);
  const humidity = finite(weather.relativeHumidity);
  const condition = object(weather.weatherTypeDTO)?.desc;
  const station = object(weather.weatherStationDTO)?.name;
  return {
    temperatureC: temp(temperature),
    ...(apparent === undefined ? {} : { apparentTemperatureC: temp(apparent) }),
    ...(dewPoint === undefined ? {} : { dewPointC: temp(dewPoint) }),
    ...(humidity === undefined ? {} : { humidityPercent: Math.round(humidity) }),
    ...(windSpeed === undefined ? {} : { windSpeedKph: windSpeed }),
    ...(windGust === undefined ? {} : { windGustKph: windGust }),
    ...(typeof weather.windDirectionCompassPoint === "string" ? { windDirection: weather.windDirectionCompassPoint } : {}),
    ...(typeof condition === "string" ? { condition } : {}),
    ...(typeof station === "string" ? { station } : {}),
  };
}

export function normalizeActivityDetail(
  raw: { splits: unknown; heartRateZones: unknown; powerZones: unknown; weather: unknown },
  measurementSystem: string | undefined,
): ActivityDetailInput {
  return {
    laps: normalizeLaps(raw.splits),
    zones: { heartRate: normalizeZones(raw.heartRateZones), power: normalizeZones(raw.powerZones) },
    weather: normalizeWeather(raw.weather, measurementSystem),
  };
}

/**
 * Fetches laps, zone times, and weather for activities that have no stored detail,
 * newest first. Saved rows are skipped on later runs, so an interrupted run resumes.
 */
export async function enrichGarminActivities(request: EnrichmentRequest): Promise<EnrichmentReport> {
  if (!request.user.id.trim()) throw new Error("A Footon user ID is required");
  const limit = request.limit ?? DEFAULT_ENRICH_LIMIT;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_ENRICH_LIMIT) throw new Error(`limit must be an integer from 1 to ${MAX_ENRICH_LIMIT}`);
  const paceMs = request.paceMs ?? DEFAULT_PACE_MS;
  if (!Number.isInteger(paceMs) || paceMs < 0 || paceMs > 60_000) throw new Error("paceMs must be an integer from 0 to 60000");
  const now = request.now ?? new Date();
  const wait = request.wait ?? sleepMs;
  const backlog = countActivitiesAwaitingDetail(request.db, request.user.id, request.range);
  const report: EnrichmentReport = {
    requested: 0, enriched: 0, failed: 0, deferred: 0, remaining: backlog,
    status: "complete", deferredUntil: null, issues: [],
  };

  // A previous run stopped on throttling; stay quiet until its cooldown expires.
  const previous = readEnrichmentState(request.db, request.user.id);
  if (previous?.deferredUntil && previous.deferredUntil > now.toISOString()) {
    report.deferred = backlog;
    report.status = "deferred";
    report.deferredUntil = previous.deferredUntil;
    return report;
  }
  const cooldown = activeProviderStop(request.db, request.user.id, "sso", now);
  if (cooldown) {
    report.deferred = backlog;
    report.status = "deferred";
    report.deferredUntil = cooldown.retryAfter;
    report.stop = cooldown;
    return report;
  }

  await requireVerifiedGarminAccount(request.db, request.user.id, request.garmin, now);
  const queue = getActivitiesAwaitingDetail(request.db, request.user.id, limit, request.range);
  report.requested = queue.length;
  if (!queue.length) {
    writeEnrichmentState(request.db, request.user.id, now, { status: "complete" });
    return report;
  }

  const call = <T>(work: () => Promise<T>) => retryRateLimited(work, request.onProgress, wait);
  // Requests run one at a time with a pause, never in parallel against one account.
  const pace = async () => { if (paceMs > 0) await wait(paceMs); };
  let measurementSystem: string | undefined;
  let throttledUntil: string | null = null;
  try { measurementSystem = await call(() => request.garmin.profile.measurementSystem()); }
  catch (error) {
    const stop = providerStop(error, now);
    // A settings failure is only ignorable when it is a record-level error.
    if (stop) {
      report.stop = stop;
      report.issues.push({ activityId: "profile", reason: stop.message });
      throttledUntil = stop.kind === "throttle" ? stop.retryAfter : null;
    }
  }

  for (const activity of report.stop ? [] : queue) {
    const garminId = activity.sourceKey?.startsWith("garmin:activity:") ? activity.sourceKey.slice("garmin:activity:".length) : undefined;
    if (!garminId) {
      report.failed++;
      report.issues.push({ activityId: activity.id, reason: "Activity has no Garmin activity ID" });
      continue;
    }
    request.onProgress?.(`${activity.localDate} ${activity.name ?? activity.activityType} (${report.enriched + report.failed + 1}/${queue.length})`);
    try {
      await pace();
      const splits = await call(() => request.garmin.activities.splits(garminId));
      await pace();
      const heartRateZones = await call(() => request.garmin.activities.heartRateInTimezones(garminId));
      await pace();
      const powerZones = await call(() => request.garmin.activities.powerInTimezones(garminId));
      await pace();
      const weather = await call(() => request.garmin.activities.weather(garminId));
      saveActivityDetail(request.db, request.user.id, activity.id, normalizeActivityDetail({ splits, heartRateZones, powerZones, weather }, measurementSystem));
      report.enriched++;
    } catch (error) {
      const stop = providerStop(error, now);
      if (stop) {
        report.stop = stop;
        if (stop.kind === "throttle") {
          // Retries are exhausted: stop the batch instead of hammering the account.
          const providerUntil = stop.retryAfter ? Date.parse(stop.retryAfter) : NaN;
          const deferUntil = Math.max(
            Number.isFinite(providerUntil) ? providerUntil : now.getTime() + DEFAULT_DEFER_MS,
            now.getTime() + MIN_DEFER_MS,
          );
          throttledUntil = new Date(deferUntil).toISOString();
          report.issues.push({ activityId: activity.id, reason: `Garmin kept throttling; enrichment paused until ${throttledUntil}` });
        } else {
          report.issues.push({ activityId: activity.id, reason: stop.message });
        }
        break;
      }
      report.failed++;
      report.issues.push({ activityId: activity.id, reason: "Garmin detail request failed; the activity stays queued" });
    }
  }

  report.remaining = countActivitiesAwaitingDetail(request.db, request.user.id, request.range);
  let finalStatus: "complete" | "partial" | "failed";
  if (throttledUntil) {
    finalStatus = report.enriched ? "partial" : "failed";
    report.deferred = report.remaining;
    report.deferredUntil = throttledUntil;
  } else {
    finalStatus = report.remaining === 0 ? "complete" : report.enriched ? "partial" : "failed";
  }
  report.status = finalStatus;
  if (report.stop) recordProviderStop(request.db, request.user.id, "sso", { ...report.stop, retryAfter: throttledUntil }, now);
  else if (report.remaining === 0) recordProviderAuthenticated(request.db, request.user.id, "sso", now);
  writeEnrichmentState(request.db, request.user.id, now, {
    status: finalStatus,
    deferredUntil: throttledUntil,
    error: throttledUntil ? "Garmin rate limit; enrichment paused until the cooldown ends" : (report.stop?.message ?? null),
  });
  return report;
}

type EnrichmentState = { status: string; lastAttemptAt: string; deferredUntil: string | null; lastError: string | null };

function readEnrichmentState(db: FootonDb, userId: string): EnrichmentState | undefined {
  return db.select({
    status: syncState.status, lastAttemptAt: syncState.lastAttemptAt,
    deferredUntil: syncState.deferredUntil, lastError: syncState.lastError,
  }).from(syncState).where(and(
    eq(syncState.userId, userId), eq(syncState.provider, "garmin"), eq(syncState.dataset, ENRICHMENT_DATASET),
  )).get();
}

function writeEnrichmentState(
  db: FootonDb,
  userId: string,
  now: Date,
  values: { status: SyncOutcome; deferredUntil?: string | null; error?: string | null },
) {
  const set = {
    lastAttemptAt: now.toISOString(),
    status: values.status,
    deferredUntil: values.deferredUntil ?? null,
    lastError: values.error ?? null,
  };
  db.insert(syncState).values({ userId, provider: "garmin", dataset: ENRICHMENT_DATASET, ...set })
    .onConflictDoUpdate({ target: [syncState.userId, syncState.provider, syncState.dataset], set }).run();
}

/** Offline view of enrichment progress for `footon sync status`. */
export function getGarminEnrichment(db: FootonDb, userId: string) {
  const state = readEnrichmentState(db, userId);
  return {
    backlog: countActivitiesAwaitingDetail(db, userId),
    status: state?.status ?? "never",
    lastAttemptAt: state?.lastAttemptAt ?? null,
    deferredUntil: state?.deferredUntil ?? null,
    lastError: state?.lastError ?? null,
  };
}
