import {
  countActivitiesAwaitingDetail,
  getActivitiesAwaitingDetail,
  saveActivityDetail,
  type ActivityDetailInput,
  type ActivityLap,
} from "@footon/blocks";
import type { Garmin } from "@footon/garmin";
import type { Athlete, FootonDb } from "@footon/storage";
import { requireGarminAccount } from "./account";
import { retryRateLimited, sleepMs, type Wait } from "./retry";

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
  remaining: number;
  issues: EnrichmentIssue[];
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
};

const MAX_LIMIT = 200;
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
  const limit = request.limit ?? 25;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) throw new Error(`limit must be an integer from 1 to ${MAX_LIMIT}`);
  const call = <T>(work: () => Promise<T>) => retryRateLimited(work, request.onProgress, request.wait ?? sleepMs);
  await requireGarminAccount(request.db, request.user.id, request.garmin);
  const queue = getActivitiesAwaitingDetail(request.db, request.user.id, limit, request.range);
  const measurementSystem = queue.length ? await call(() => request.garmin.profile.measurementSystem()).catch(() => undefined) : undefined;
  const report: EnrichmentReport = { requested: queue.length, enriched: 0, failed: 0, remaining: 0, issues: [] };

  for (const activity of queue) {
    const garminId = activity.sourceKey?.startsWith("garmin:activity:") ? activity.sourceKey.slice("garmin:activity:".length) : undefined;
    if (!garminId) {
      report.failed++;
      report.issues.push({ activityId: activity.id, reason: "Activity has no Garmin activity ID" });
      continue;
    }
    request.onProgress?.(`${activity.localDate} ${activity.name ?? activity.activityType} (${report.enriched + report.failed + 1}/${queue.length})`);
    try {
      const [splits, heartRateZones, powerZones, weather] = await Promise.all([
        call(() => request.garmin.activities.splits(garminId)),
        call(() => request.garmin.activities.heartRateInTimezones(garminId)),
        call(() => request.garmin.activities.powerInTimezones(garminId)),
        call(() => request.garmin.activities.weather(garminId)),
      ]);
      saveActivityDetail(request.db, request.user.id, activity.id, normalizeActivityDetail({ splits, heartRateZones, powerZones, weather }, measurementSystem));
      report.enriched++;
    } catch {
      report.failed++;
      report.issues.push({ activityId: activity.id, reason: "Garmin detail request failed; the activity stays queued" });
    }
  }
  report.remaining = countActivitiesAwaitingDetail(request.db, request.user.id, request.range);
  return report;
}
