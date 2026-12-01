import { and, asc, desc, eq, gte, lte } from "drizzle-orm";
import type { FootonDb } from "@footon/storage";
import {
  activityLapsSchema,
  activityWeatherSchema,
  activityZoneArraySchema,
  type ActivityLap,
  type ActivityWeather,
  type ActivityZones,
} from "./activity-details";
import { completedActivityFromRow, type CompletedActivity } from "./activities";
import { activityDetails, completedActivities } from "./db/athlete-schema";
import { validateDate } from "./time";

export type RunningInputRange = { startDate: string; endDate: string };

export type AnalyticsComponent<T> =
  | { status: "missing" }
  | { status: "invalid" }
  | { status: "available"; value: T };

export type AnalyticsDetail = {
  laps: AnalyticsComponent<ActivityLap[]>;
  heartRateZones: AnalyticsComponent<ActivityZones["heartRate"]>;
  powerZones: AnalyticsComponent<ActivityZones["power"]>;
  weather: AnalyticsComponent<ActivityWeather>;
};

export type RunningActivity = Omit<CompletedActivity, "activityType"> & { activityType: "run" };
export type RunningInput = { activity: RunningActivity; detail: AnalyticsDetail };

type JoinedActivityRow = {
  activity: typeof completedActivities.$inferSelect;
  lapsJson: string | null;
  zonesJson: string | null;
  weatherJson: string | null;
};

function parseComponent<T>(json: string | null, schema: { safeParse(value: unknown): { success: true; data: T } | { success: false } }): AnalyticsComponent<T> {
  if (json === null) return { status: "missing" };
  let raw: unknown;
  try {
    raw = JSON.parse(json) as unknown;
  } catch {
    return { status: "invalid" };
  }
  const parsed = schema.safeParse(raw);
  return parsed.success ? { status: "available", value: parsed.data } : { status: "invalid" };
}

function parseZoneComponents(json: string | null): Pick<AnalyticsDetail, "heartRateZones" | "powerZones"> {
  if (json === null) return { heartRateZones: { status: "missing" }, powerZones: { status: "missing" } };
  let raw: unknown;
  try {
    raw = JSON.parse(json) as unknown;
  } catch {
    return { heartRateZones: { status: "invalid" }, powerZones: { status: "invalid" } };
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { heartRateZones: { status: "invalid" }, powerZones: { status: "invalid" } };
  }
  const value = raw as Record<string, unknown>;
  const parseAxis = (key: "heartRate" | "power"): AnalyticsComponent<ActivityZones[typeof key]> => {
    if (!Object.hasOwn(value, key) || value[key] === null || value[key] === undefined) return { status: "missing" };
    const parsed = activityZoneArraySchema.safeParse(value[key]);
    return parsed.success ? { status: "available", value: parsed.data } : { status: "invalid" };
  };
  return { heartRateZones: parseAxis("heartRate"), powerZones: parseAxis("power") };
}

function fromJoinedRow(row: JoinedActivityRow): RunningInput {
  const activity = completedActivityFromRow(row.activity);
  if (activity.activityType !== "run") throw new Error("Running activity query returned a non-run activity");
  return {
    activity: { ...activity, activityType: "run" },
    detail: {
      laps: parseComponent(row.lapsJson, activityLapsSchema),
      ...parseZoneComponents(row.zonesJson),
      weather: parseComponent(row.weatherJson, activityWeatherSchema),
    },
  };
}

function checkedRange(range: RunningInputRange) {
  const startDate = validateDate(range.startDate);
  const endDate = validateDate(range.endDate);
  if (startDate > endDate) throw new Error("startDate must not be after endDate");
  return { startDate, endDate };
}

/** Reads one athlete's run summaries and independently parsed detail components in one joined query. */
export function readRunningInputs(db: FootonDb, userId: string, range: RunningInputRange): RunningInput[] {
  const dates = checkedRange(range);
  return db.select({
    activity: completedActivities,
    lapsJson: activityDetails.lapsJson,
    zonesJson: activityDetails.zonesJson,
    weatherJson: activityDetails.weatherJson,
  }).from(completedActivities)
    .leftJoin(activityDetails, eq(activityDetails.activityId, completedActivities.id))
    .where(and(
      eq(completedActivities.userId, userId),
      eq(completedActivities.activityType, "run"),
      gte(completedActivities.localDate, dates.startDate),
      lte(completedActivities.localDate, dates.endDate),
    ))
    .orderBy(asc(completedActivities.startedAt), asc(completedActivities.id))
    .all()
    .map(fromJoinedRow);
}

/** Returns undefined for a missing, foreign, or unsupported non-run ID. */
export function readRunningInput(db: FootonDb, userId: string, activityId: string): RunningInput | undefined {
  const row = db.select({
    activity: completedActivities,
    lapsJson: activityDetails.lapsJson,
    zonesJson: activityDetails.zonesJson,
    weatherJson: activityDetails.weatherJson,
  }).from(completedActivities)
    .leftJoin(activityDetails, eq(activityDetails.activityId, completedActivities.id))
    .where(and(
      eq(completedActivities.id, activityId),
      eq(completedActivities.userId, userId),
      eq(completedActivities.activityType, "run"),
    ))
    .limit(1)
    .get();
  return row ? fromJoinedRow(row) : undefined;
}

/** Selects the most recently started run for this athlete, with a stable UUID tie-break. */
export function readLatestRunningInput(db: FootonDb, userId: string): RunningInput | undefined {
  const row = db.select({
    activity: completedActivities,
    lapsJson: activityDetails.lapsJson,
    zonesJson: activityDetails.zonesJson,
    weatherJson: activityDetails.weatherJson,
  }).from(completedActivities)
    .leftJoin(activityDetails, eq(activityDetails.activityId, completedActivities.id))
    .where(and(
      eq(completedActivities.userId, userId),
      eq(completedActivities.activityType, "run"),
    ))
    .orderBy(desc(completedActivities.startedAt), desc(completedActivities.id))
    .limit(1)
    .get();
  return row ? fromJoinedRow(row) : undefined;
}
