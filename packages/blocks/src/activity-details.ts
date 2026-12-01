import { and, desc, eq, gte, isNotNull, isNull, like, lte, sql } from "drizzle-orm";
import type { FootonDb } from "@footon/storage";
import * as z from "zod/v4";
import { activityDetails, completedActivities } from "./db/athlete-schema";
import { completedActivityFromRow, getCompletedActivity, type CompletedActivity } from "./activities";

export const activityLapSchema = z.object({
  index: z.number().int().positive(),
  distanceMeters: z.number().finite().nonnegative(),
  durationSeconds: z.number().finite().nonnegative(),
  movingDurationSeconds: z.number().finite().nonnegative().optional(),
  averageHeartRateBpm: z.number().int().min(1).max(250).optional(),
  maxHeartRateBpm: z.number().int().min(1).max(250).optional(),
  elevationGainMeters: z.number().finite().nonnegative().optional(),
  calories: z.number().finite().nonnegative().optional(),
  averageCadence: z.number().finite().nonnegative().optional(),
  averagePowerWatts: z.number().finite().nonnegative().optional(),
  maxPowerWatts: z.number().finite().nonnegative().optional(),
}).strict();

export const activityZoneSchema = z.object({
  zone: z.number().int().min(1).max(20),
  seconds: z.number().finite().nonnegative(),
  lowBoundary: z.number().finite().nonnegative().optional(),
}).strict();

export const activityZoneArraySchema = z.array(activityZoneSchema).max(20);
export const activityLapsSchema = z.array(activityLapSchema).max(500);

export const activityZonesSchema = z.object({
  heartRate: activityZoneArraySchema,
  power: activityZoneArraySchema,
}).strict();

export const activityWeatherSchema = z.object({
  temperatureC: z.number().finite(),
  apparentTemperatureC: z.number().finite().optional(),
  dewPointC: z.number().finite().optional(),
  humidityPercent: z.number().finite().min(0).max(100).optional(),
  windSpeedKph: z.number().finite().nonnegative().optional(),
  windGustKph: z.number().finite().nonnegative().optional(),
  windDirection: z.string().trim().max(16).optional(),
  condition: z.string().trim().max(80).optional(),
  station: z.string().trim().max(120).optional(),
}).strict();

export const activityDetailInputSchema = z.object({
  laps: activityLapsSchema,
  zones: activityZonesSchema,
  weather: activityWeatherSchema.nullable(),
}).strict();

export type ActivityLap = z.infer<typeof activityLapSchema>;
export type ActivityZones = z.infer<typeof activityZonesSchema>;
export type ActivityWeather = z.infer<typeof activityWeatherSchema>;
export type ActivityDetailInput = z.infer<typeof activityDetailInputSchema>;
export type ActivityDetail = ActivityDetailInput & { activityId: string; enrichedAt: string };

function fromRow(row: typeof activityDetails.$inferSelect): ActivityDetail {
  return {
    activityId: row.activityId,
    enrichedAt: row.enrichedAt,
    ...activityDetailInputSchema.parse({
      laps: JSON.parse(row.lapsJson) as unknown,
      zones: JSON.parse(row.zonesJson) as unknown,
      weather: row.weatherJson === null ? null : JSON.parse(row.weatherJson) as unknown,
    }),
  };
}

/** Stores Garmin's already-computed laps, zone times, and weather for one activity. */
export function saveActivityDetail(db: FootonDb, userId: string, activityId: string, rawInput: ActivityDetailInput): ActivityDetail {
  if (!getCompletedActivity(db, userId, activityId)) throw new Error(`Unknown activity ${activityId}`);
  const input = activityDetailInputSchema.parse(rawInput);
  const values = {
    activityId,
    lapsJson: JSON.stringify(input.laps),
    zonesJson: JSON.stringify(input.zones),
    weatherJson: input.weather === null ? null : JSON.stringify(input.weather),
    enrichedAt: new Date().toISOString(),
  };
  db.insert(activityDetails).values(values).onConflictDoUpdate({
    target: activityDetails.activityId,
    set: { lapsJson: values.lapsJson, zonesJson: values.zonesJson, weatherJson: values.weatherJson, enrichedAt: values.enrichedAt },
  }).run();
  return { ...input, activityId, enrichedAt: values.enrichedAt };
}

export function getActivityDetail(db: FootonDb, userId: string, activityId: string): ActivityDetail | undefined {
  if (!getCompletedActivity(db, userId, activityId)) return undefined;
  const row = db.select().from(activityDetails).where(eq(activityDetails.activityId, activityId)).get();
  return row ? fromRow(row) : undefined;
}

/** Activities without stored detail, newest first: the resumable enrichment queue. */
export function getActivitiesAwaitingDetail(
  db: FootonDb,
  userId: string,
  limit = 25,
  range?: { startDate: string; endDate: string },
): CompletedActivity[] {
  if (!Number.isInteger(limit) || limit < 1) throw new Error("limit must be a positive integer");
  const conditions = [
    eq(completedActivities.userId, userId),
    isNull(activityDetails.activityId),
    eq(completedActivities.source, "garmin"),
    isNotNull(completedActivities.sourceKey),
    like(completedActivities.sourceKey, "garmin:activity:%"),
  ];
  if (range) conditions.push(gte(completedActivities.localDate, range.startDate), lte(completedActivities.localDate, range.endDate));
  return db.select({ activity: completedActivities }).from(completedActivities)
    .leftJoin(activityDetails, eq(activityDetails.activityId, completedActivities.id))
    .where(and(...conditions))
    .orderBy(desc(completedActivities.startedAt))
    .limit(limit)
    .all()
    .map(row => completedActivityFromRow(row.activity));
}

export function countActivitiesAwaitingDetail(
  db: FootonDb,
  userId: string,
  range?: { startDate: string; endDate: string },
): number {
  const conditions = [
    eq(completedActivities.userId, userId),
    isNull(activityDetails.activityId),
    eq(completedActivities.source, "garmin"),
    isNotNull(completedActivities.sourceKey),
    like(completedActivities.sourceKey, "garmin:activity:%"),
  ];
  if (range) conditions.push(gte(completedActivities.localDate, range.startDate), lte(completedActivities.localDate, range.endDate));
  return db.select({ count: sql<number>`count(*)` }).from(completedActivities)
    .leftJoin(activityDetails, eq(activityDetails.activityId, completedActivities.id))
    .where(and(...conditions))
    .get()?.count ?? 0;
}
