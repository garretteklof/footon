import { completedActivityInputSchema, type CompletedActivityInput } from "@footon/blocks";
import { observationInputSchema, type ObservationInput } from "@footon/vitals";

type Ready<T> = { status: "ready"; value: T; reference: string };
type Skipped = { status: "skipped"; reason: string; reference: string };
type Failed = { status: "failed"; reason: string; reference: string };
export type Normalized<T> = Ready<T> | Skipped | Failed;

const ready = <T>(value: T, reference: string): Ready<T> => ({ status: "ready", value, reference });
const skipped = (reference: string, reason: string): Skipped => ({ status: "skipped", reference, reason });
const failed = (reference: string, reason: string): Failed => ({ status: "failed", reference, reason });

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function array(value: unknown): value is unknown[] {
  return Array.isArray(value);
}

function validDate(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function zonedParts(timestamp: number, timeZone: string) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(timestamp);
  const value = (type: string) => Number(parts.find(part => part.type === type)?.value);
  return { year: value("year"), month: value("month"), day: value("day"), hour: value("hour"), minute: value("minute"), second: value("second") };
}

function validTimeZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone }).format(0);
    return true;
  } catch {
    return false;
  }
}

function localDateAt(timestamp: number, timeZone: string): string {
  const parts = zonedParts(timestamp, timeZone);
  return `${String(parts.year).padStart(4, "0")}-${String(parts.month).padStart(2, "0")}-${String(parts.day).padStart(2, "0")}`;
}

function localWallTimeToInstant(localTime: string, timeZone: string): Date {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?$/.exec(localTime);
  if (!match || !validTimeZone(timeZone)) throw new Error("invalid local time");
  const [, yearText, monthText, dayText, hourText, minuteText, secondText = "0", millisecondText = "0"] = match;
  const components = [yearText, monthText, dayText, hourText, minuteText, secondText, millisecondText.padEnd(3, "0")].map(Number);
  const [year, month, day, hour, minute, second, millisecond] = components as [number, number, number, number, number, number, number];
  const target = Date.UTC(year, month - 1, day, hour, minute, second, millisecond);
  const check = new Date(target);
  if (check.getUTCFullYear() !== year || check.getUTCMonth() + 1 !== month || check.getUTCDate() !== day || hour > 23 || minute > 59 || second > 59) {
    throw new Error("invalid local time");
  }

  let candidate = target;
  for (let attempt = 0; attempt < 4; attempt++) {
    const parts = zonedParts(candidate, timeZone);
    const represented = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second, millisecond);
    const adjustment = target - represented;
    if (adjustment === 0) return new Date(candidate);
    candidate += adjustment;
  }
  const final = zonedParts(candidate, timeZone);
  if (Date.UTC(final.year, final.month - 1, final.day, final.hour, final.minute, final.second, millisecond) !== target) {
    throw new Error("local time does not exist in time zone");
  }
  return new Date(candidate);
}

export function localNoonAt(date: string, timeZone: string): string {
  if (!validDate(date) || !validTimeZone(timeZone)) throw new Error("invalid date or timezone");
  return localWallTimeToInstant(`${date}T12:00:00`, timeZone).toISOString();
}

function parseActivityInstant(gmt: unknown, local: unknown, timeZone: string): string | undefined {
  if (typeof gmt === "string" && gmt.length > 0) {
    const hasZone = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(gmt);
    const timestamp = Date.parse(hasZone ? gmt : `${gmt}Z`);
    return Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : undefined;
  }
  if (typeof local === "string" && local.length > 0) {
    const instant = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(local)
      ? new Date(local)
      : localWallTimeToInstant(local, timeZone);
    return Number.isFinite(instant.getTime()) ? instant.toISOString() : undefined;
  }
  return undefined;
}

function optionalNumber(value: unknown, round = false): number | undefined | null {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  return round ? Math.round(value) : value;
}

function normalizeActivityType(record: Record<string, unknown>): CompletedActivityInput["activityType"] {
  const type = object(record.activityType) ?? object(record.activityTypeDTO);
  const key = typeof type?.typeKey === "string" ? type.typeKey.toLowerCase() : "";
  if (/run/.test(key)) return "run";
  if (/walk|hike/.test(key)) return "walk";
  if (/bike|cycl|ride/.test(key)) return "bike";
  if (/swim/.test(key)) return "swim";
  if (/strength|weight/.test(key)) return "strength";
  return "other";
}

export function normalizeActivity(raw: unknown, timeZone: string): Normalized<CompletedActivityInput> {
  const activity = object(raw);
  if (!activity) return failed("activity:unknown", "Activity response is not an object");
  const reference = typeof activity.activityId === "number" || typeof activity.activityId === "string"
    ? String(activity.activityId)
    : "unknown";
  if (!/^\d+$/.test(reference) || reference === "0") return failed(`activity:${reference}`, "Activity ID is missing or invalid");

  const summary = object(activity.summaryDTO) ?? {};
  const value = (key: string) => activity[key] ?? summary[key];
  let startedAt: string | undefined;
  try {
    startedAt = parseActivityInstant(value("startTimeGMT"), value("startTimeLocal"), timeZone);
  } catch {
    return failed(`activity:${reference}`, "Activity timestamp is invalid for the configured timezone");
  }
  if (!startedAt) return failed(`activity:${reference}`, "Activity start timestamp is missing or invalid");

  const durationRaw = value("elapsedDuration") ?? value("duration");
  const duration = typeof durationRaw === "number" && Number.isFinite(durationRaw) ? Math.round(durationRaw) : undefined;
  if (!duration || duration < 1) return failed(`activity:${reference}`, "Activity duration is missing or invalid");

  const moving = optionalNumber(value("movingDuration"), true);
  const distance = optionalNumber(value("distance"));
  const elevation = optionalNumber(value("elevationGain"));
  const averageHeartRate = optionalNumber(value("averageHR"), true);
  const maxHeartRate = optionalNumber(value("maxHR"), true);
  if (moving === null || distance === null || elevation === null || averageHeartRate === null || maxHeartRate === null) {
    return failed(`activity:${reference}`, "Activity summary contains a malformed numeric field");
  }

  const rawInput: CompletedActivityInput = {
    activityType: normalizeActivityType(activity),
    startedAt,
    durationSeconds: duration,
    ...(moving === undefined ? {} : { movingDurationSeconds: moving }),
    ...(distance === undefined ? {} : { distanceMeters: distance }),
    ...(elevation === undefined ? {} : { elevationGainMeters: elevation }),
    ...(averageHeartRate === undefined ? {} : { averageHeartRateBpm: averageHeartRate }),
    ...(maxHeartRate === undefined ? {} : { maxHeartRateBpm: maxHeartRate }),
    ...(typeof activity.activityName === "string" && activity.activityName.trim() ? { name: activity.activityName.trim() } : {}),
    source: "garmin",
    sourceKey: `garmin:activity:${reference}`,
  };
  try {
    return ready(completedActivityInputSchema.parse(rawInput), `activity:${reference}`);
  } catch {
    return failed(`activity:${reference}`, "Activity summary failed Blocks validation");
  }
}

function normalizedObservation(rawInput: ObservationInput, reference: string): Normalized<ObservationInput> {
  try {
    return ready(observationInputSchema.parse(rawInput), reference);
  } catch {
    return failed(reference, "Measurement failed Vitals validation");
  }
}

export function normalizeRestingHeartRate(rows: readonly unknown[], timeZone: string): Normalized<ObservationInput>[] {
  return rows.map(raw => {
    const row = object(raw);
    const date = row?.calendarDate;
    const reference = validDate(date) ? `rhr:${date}` : "rhr:unknown-date";
    if (!row || !validDate(date)) return failed(reference, "Resting heart-rate date is missing or invalid");
    if (row.value === undefined || row.value === null) return skipped(reference, "Garmin returned no resting heart rate");
    if (typeof row.value !== "number" || !Number.isFinite(row.value)) return failed(reference, "Resting heart rate is not numeric");
    let observedAt: string;
    try { observedAt = localNoonAt(date, timeZone); }
    catch { return failed(reference, "Resting heart-rate date or timezone is invalid"); }
    return normalizedObservation({
      metric: "resting_heart_rate", value: row.value, unit: "bpm", observedAt,
      source: "garmin", sourceKey: `garmin:rhr:${date}`,
    }, reference);
  });
}

export function normalizeHrvRange(raw: unknown, timeZone: string): Normalized<ObservationInput>[] {
  if (raw === null || raw === undefined) return [];
  const response = object(raw);
  if (!response) return [failed("hrv:range", "HRV range response is not an object")];
  const summaries = response.hrvSummaries;
  if (summaries === undefined) return Object.keys(response).length === 0 ? [] : [failed("hrv:range", "HRV range response has no hrvSummaries field")];
  if (!Array.isArray(summaries)) return [failed("hrv:range", "HRV summaries are not an array")];
  return summaries.map(rawSummary => {
    const summary = object(rawSummary);
    const date = summary?.calendarDate;
    const reference = validDate(date) ? `hrv:${date}` : "hrv:unknown-date";
    if (!summary || !validDate(date)) return failed(reference, "HRV date is missing or invalid");
    if (summary.lastNightAvg === undefined || summary.lastNightAvg === null) return skipped(reference, "Garmin returned no nightly HRV value");
    if (typeof summary.lastNightAvg !== "number" || !Number.isFinite(summary.lastNightAvg)) return failed(reference, "Nightly HRV is not numeric");
    let observedAt: string;
    try { observedAt = localNoonAt(date, timeZone); }
    catch { return failed(reference, "HRV date or timezone is invalid"); }
    return normalizedObservation({
      metric: "hrv_rmssd", value: summary.lastNightAvg, unit: "ms", observedAt,
      source: "garmin", sourceKey: `garmin:hrv_rmssd:${date}`,
    }, reference);
  });
}

export function normalizeSleepDaily(rows: readonly unknown[], timeZone: string): Normalized<ObservationInput>[] {
  return rows.map(raw => {
    const row = object(raw);
    const date = row?.calendarDate;
    const reference = validDate(date) ? `sleep:${date}` : "sleep:unknown-date";
    if (!row || !validDate(date)) return failed(reference, "Sleep date is missing or invalid");
    const values = object(row.values);
    const seconds = values?.totalSleepTimeInSeconds;
    if (seconds === undefined || seconds === null) return skipped(reference, "Garmin returned no total sleep duration");
    if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds < 0) return failed(reference, "Total sleep duration is invalid");
    let observedAt: string;
    try { observedAt = localNoonAt(date, timeZone); }
    catch { return failed(reference, "Sleep date or timezone is invalid"); }
    return normalizedObservation({
      metric: "sleep_duration", value: seconds / 60, unit: "minutes", observedAt,
      source: "garmin", sourceKey: `garmin:sleep_duration:${date}`,
    }, reference);
  });
}

export function normalizeWeightRange(raw: unknown, timeZone: string): Normalized<ObservationInput>[] {
  if (raw === null || raw === undefined) return [];
  const response = object(raw);
  if (!response) return [failed("weight:range", "Weight range response is not an object")];
  const summaries = response.dailyWeightSummaries;
  if (summaries === undefined) return Object.keys(response).length === 0 ? [] : [failed("weight:range", "Weight range response has no dailyWeightSummaries field")];
  if (!Array.isArray(summaries)) return [failed("weight:range", "Weight daily summaries are not an array")];
  const entries: unknown[] = [];
  for (const rawSummary of summaries) {
    const summary = object(rawSummary);
    if (!summary) return [failed("weight:range", "Weight daily summary is not an object")];
    if (summary.allWeightMetrics !== undefined && !array(summary.allWeightMetrics)) {
      return [failed("weight:range", "Weight summary entries are not an array")];
    }
    if (array(summary.allWeightMetrics) && summary.allWeightMetrics.length > 0) entries.push(...summary.allWeightMetrics);
    else if (summary.latestWeight !== null && summary.latestWeight !== undefined) entries.push(summary.latestWeight);
    else if (typeof summary.numOfWeightEntries === "number" && summary.numOfWeightEntries > 0) {
      return [failed("weight:range", "Weight summary reports records but contains no weight entries")];
    }
  }
  if (summaries.length === 0) return [];
  type WeightCandidate = { result: Normalized<ObservationInput> } | { date: string; grams: number; observedAt: string; key?: string; reference: string };
  const rows: WeightCandidate[] = entries.map((rawEntry, index) => {
    const entry = object(rawEntry);
    if (!entry) return { result: failed(`weight:${index}`, "Weight entry is not an object") };
    const grams = entry.weight;
    if (grams === undefined || grams === null) return { result: skipped(`weight:${index}`, "Garmin returned no weight value") };
    if (typeof grams !== "number" || !Number.isFinite(grams) || grams <= 0) return { result: failed(`weight:${index}`, "Weight is not a positive gram value") };
    const timestamp = entry.timestampGMT;
    if (timestamp !== undefined && timestamp !== null && (typeof timestamp !== "number" || !Number.isFinite(timestamp))) {
      return { result: failed(`weight:${index}`, "Weight timestamp is invalid") };
    }
    const timestampMs = typeof timestamp === "number" ? timestamp : undefined;
    let date: string | undefined;
    try { date = validDate(entry.calendarDate) ? entry.calendarDate : timestampMs === undefined ? undefined : localDateAt(timestampMs, timeZone); }
    catch { return { result: failed(`weight:${index}`, "Weight date or timezone is invalid") }; }
    if (!date) return { result: failed(`weight:${index}`, "Weight date is missing or invalid") };
    const samplePk = entry.samplePk;
    const key = typeof samplePk === "number" && Number.isFinite(samplePk)
      ? `garmin:weight:${samplePk}`
      : timestampMs !== undefined ? `garmin:weight:timestamp:${timestampMs}` : undefined;
    let observedAt: string;
    try { observedAt = timestampMs === undefined ? localNoonAt(date, timeZone) : new Date(timestampMs).toISOString(); }
    catch { return { result: failed(`weight:${date}`, "Weight timestamp or timezone is invalid") };
    }
    return { date, grams, observedAt, key, reference: `weight:${date}` };
  });
  const unresolvedByDate = new Map<string, number>();
  for (const row of rows) if ("date" in row && row.date && !row.key) unresolvedByDate.set(row.date, (unresolvedByDate.get(row.date) ?? 0) + 1);
  const seen = new Set<string>();
  return rows.map(row => {
    if ("result" in row) return row.result;
    const sourceKey = row.key ?? (unresolvedByDate.get(row.date) === 1 ? `garmin:weight:date:${row.date}` : undefined);
    if (!sourceKey) return failed(row.reference, "Multiple weight entries lack a stable Garmin sample ID");
    if (seen.has(sourceKey)) return failed(row.reference, "Duplicate weight sample ID in Garmin response");
    seen.add(sourceKey);
    return normalizedObservation({
      metric: "body_weight", value: row.grams / 1000, unit: "kg", observedAt: row.observedAt,
      source: "garmin", sourceKey,
    }, row.reference);
  });
}

/** Garmin's daily VO2 max series: `[{ generic: { calendarDate, vo2MaxPreciseValue } }]`. */
export function normalizeVo2MaxRange(raw: unknown, timeZone: string): Normalized<ObservationInput>[] {
  const entries = Array.isArray(raw) ? raw : raw === null || raw === undefined ? [] : [raw];
  return entries.map(entry => {
    const generic = object(object(entry)?.generic);
    const date = generic?.calendarDate;
    const reference = validDate(date) ? `vo2max:${date}` : "vo2max:unknown-date";
    if (!generic || !validDate(date)) return failed(reference, "VO2 max date is missing or invalid");
    const precise = optionalNumber(generic.vo2MaxPreciseValue);
    const whole = optionalNumber(generic.vo2MaxValue);
    const value = precise ?? whole;
    if (value === null) return failed(reference, "VO2 max is not numeric");
    if (value === undefined) return skipped(reference, "Garmin returned no VO2 max value");
    let observedAt: string;
    try { observedAt = localNoonAt(date, timeZone); }
    catch { return failed(reference, "VO2 max date or timezone is invalid"); }
    return normalizedObservation({
      metric: "vo2max", value: Math.round(value * 10) / 10, unit: "ml/kg/min", observedAt,
      source: "garmin", sourceKey: `garmin:vo2max:${date}`,
    }, reference);
  });
}

/** Garmin's training-readiness list for one date; the score is already Garmin's summary. */
export function normalizeTrainingReadiness(raw: unknown, date: string, timeZone: string): Normalized<ObservationInput> | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const entries = raw.map(object).filter((entry): entry is Record<string, unknown> => entry !== undefined);
  if (!entries.length) return undefined;
  const entry = entries.find(item => item.calendarDate === date);
  const reference = `readiness:${date}`;
  if (!entry) return skipped(reference, "Training readiness date does not match the requested date");
  const score = optionalNumber(entry.score, true);
  if (score === null) return failed(reference, "Training readiness score is not numeric");
  if (score === undefined) return failed(reference, "Training readiness score is missing");
  let observedAt: string;
  try { observedAt = localNoonAt(date, timeZone); }
  catch { return failed(reference, "Training readiness date or timezone is invalid"); }
  return normalizedObservation({
    metric: "training_readiness", value: score, unit: "score_0_100", observedAt,
    source: "garmin", sourceKey: `garmin:readiness:${date}`,
  }, reference);
}
