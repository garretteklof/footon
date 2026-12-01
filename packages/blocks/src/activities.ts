import { and, asc, desc, eq, gte, lte, sql } from "drizzle-orm";
import type { FootonDb } from "@footon/storage";
import * as z from "zod/v4";
import { completedActivities } from "./db/athlete-schema";
import { addDays, localDateAt, mondayOf, validateDate } from "./time";

export const ACTIVITY_TYPES = ["run", "walk", "bike", "swim", "strength", "other"] as const;
const sourceSchema = z.string().trim().min(1).max(64).regex(/^[a-z0-9][a-z0-9_-]*$/);
const activityBaseSchema = z.object({
  startedAt: z.string().datetime({ offset: true }),
  durationSeconds: z.number().int().positive().max(86400),
  movingDurationSeconds: z.number().int().min(0).max(86400).optional(),
  distanceMeters: z.number().finite().min(0).max(1000000).optional(),
  elevationGainMeters: z.number().finite().min(0).max(100000).optional(),
  averageHeartRateBpm: z.number().int().min(1).max(250).optional(),
  maxHeartRateBpm: z.number().int().min(1).max(250).optional(),
  name: z.string().trim().min(1).max(200).optional(),
  source: sourceSchema.optional(),
  sourceKey: z.string().trim().min(1).max(200).optional(),
  note: z.string().trim().max(1000).optional(),
}).strict();

export const completedActivityInputSchema = z.object({
  ...activityBaseSchema.shape,
  activityType: z.enum(ACTIVITY_TYPES),
}).strict().superRefine((input, context) => {
  if (input.sourceKey && (!input.source || input.source === "manual")) {
    context.addIssue({ code: "custom", message: "sourceKey requires a non-manual source", path: ["sourceKey"] });
  }
});

export type CompletedActivityInput = z.infer<typeof completedActivityInputSchema>;
export type CompletedActivityRange = { startDate: string; endDate: string; activityType?: typeof ACTIVITY_TYPES[number] };
export type CompletedActivity = {
  id: string;
  userId: string;
  activityType: typeof ACTIVITY_TYPES[number];
  startedAt: string;
  localDate: string;
  timezone: string;
  durationSeconds: number;
  movingDurationSeconds: number | null;
  distanceMeters: number | null;
  elevationGainMeters: number | null;
  averageHeartRateBpm: number | null;
  maxHeartRateBpm: number | null;
  name: string | null;
  source: string;
  sourceKey: string | null;
  note: string | null;
};

function fromRow(row: typeof completedActivities.$inferSelect): CompletedActivity {
  const parsed = completedActivityInputSchema.parse({
    activityType: row.activityType,
    startedAt: row.startedAt,
    durationSeconds: row.durationSeconds,
    ...(row.movingDurationSeconds === null ? {} : { movingDurationSeconds: row.movingDurationSeconds }),
    ...(row.distanceMeters === null ? {} : { distanceMeters: row.distanceMeters }),
    ...(row.elevationGainMeters === null ? {} : { elevationGainMeters: row.elevationGainMeters }),
    ...(row.averageHeartRateBpm === null ? {} : { averageHeartRateBpm: row.averageHeartRateBpm }),
    ...(row.maxHeartRateBpm === null ? {} : { maxHeartRateBpm: row.maxHeartRateBpm }),
    ...(row.name === null ? {} : { name: row.name }),
    source: row.source,
    ...(row.sourceKey === null ? {} : { sourceKey: row.sourceKey }),
    ...(row.note === null ? {} : { note: row.note }),
  });
  return {
    id: row.id,
    userId: row.userId,
    activityType: parsed.activityType,
    startedAt: row.startedAt,
    localDate: row.localDate,
    timezone: row.timezone,
    durationSeconds: row.durationSeconds,
    movingDurationSeconds: row.movingDurationSeconds,
    distanceMeters: row.distanceMeters,
    elevationGainMeters: row.elevationGainMeters,
    averageHeartRateBpm: row.averageHeartRateBpm,
    maxHeartRateBpm: row.maxHeartRateBpm,
    name: row.name,
    source: row.source,
    sourceKey: row.sourceKey,
    note: row.note,
  };
}

export function completedActivityFromRow(row: typeof completedActivities.$inferSelect): CompletedActivity {
  return fromRow(row);
}

type ActivityTiming = Pick<CompletedActivity, "durationSeconds" | "movingDurationSeconds">;
type ActivityPace = ActivityTiming & Pick<CompletedActivity, "distanceMeters">;

/** Moving time is usable only when positive and no longer than elapsed time. */
export function usableMovingSeconds(activity: ActivityTiming): number | null {
  const moving = activity.movingDurationSeconds;
  return moving !== null && moving > 0 && moving <= activity.durationSeconds ? moving : null;
}

export function paceSecondsPerKm(activity: ActivityPace): number | null {
  const distance = activity.distanceMeters;
  const moving = usableMovingSeconds(activity);
  return distance !== null && distance > 0 && moving !== null ? 1000 * moving / distance : null;
}

export function getCompletedActivity(db: FootonDb, userId: string, activityId: string): CompletedActivity | undefined {
  const row = db.select().from(completedActivities).where(and(
    eq(completedActivities.id, activityId),
    eq(completedActivities.userId, userId),
  )).get();
  return row ? fromRow(row) : undefined;
}

export function recordCompletedActivity(
  db: FootonDb,
  userId: string,
  timezone: string,
  rawInput: CompletedActivityInput,
): CompletedActivity {
  if (!userId.trim()) throw new Error("userId is required");
  const input = completedActivityInputSchema.parse(rawInput);
  const startedAt = new Date(input.startedAt).toISOString();
  const localDate = localDateAt(Date.parse(startedAt), timezone);
  const id = crypto.randomUUID();
  const source = input.source ?? "manual";
  const sourceKey = input.sourceKey ?? null;
  const inserted = db.insert(completedActivities).values({
    id,
    userId,
    activityType: input.activityType,
    startedAt,
    localDate,
    timezone,
    durationSeconds: input.durationSeconds,
    movingDurationSeconds: input.movingDurationSeconds ?? null,
    distanceMeters: input.distanceMeters ?? null,
    elevationGainMeters: input.elevationGainMeters ?? null,
    averageHeartRateBpm: input.averageHeartRateBpm ?? null,
    maxHeartRateBpm: input.maxHeartRateBpm ?? null,
    name: input.name ?? null,
    source,
    sourceKey,
    note: input.note ?? null,
  }).onConflictDoNothing().returning().get();
  if (inserted) return fromRow(inserted);
  if (sourceKey !== null) {
    const existing = db.select().from(completedActivities).where(and(
      eq(completedActivities.userId, userId),
      eq(completedActivities.source, source),
      eq(completedActivities.sourceKey, sourceKey),
    )).get();
    if (existing) return fromRow(existing);
  }
  throw new Error("Activity could not be recorded");
}

export type ImportedActivityResult = {
  status: "imported" | "updated" | "unchanged";
  record: CompletedActivity;
};

export function upsertImportedActivity(
  db: FootonDb,
  userId: string,
  timezone: string,
  rawInput: CompletedActivityInput,
): ImportedActivityResult {
  if (!userId.trim()) throw new Error("userId is required");
  const input = completedActivityInputSchema.parse(rawInput);
  if (!input.source || input.source === "manual" || !input.sourceKey) {
    throw new Error("Imported activities require a non-manual source and sourceKey");
  }
  const startedAt = new Date(input.startedAt).toISOString();
  const localDate = localDateAt(Date.parse(startedAt), timezone);
  const values = {
    userId,
    activityType: input.activityType,
    startedAt,
    localDate,
    timezone,
    durationSeconds: input.durationSeconds,
    movingDurationSeconds: input.movingDurationSeconds ?? null,
    distanceMeters: input.distanceMeters ?? null,
    elevationGainMeters: input.elevationGainMeters ?? null,
    averageHeartRateBpm: input.averageHeartRateBpm ?? null,
    maxHeartRateBpm: input.maxHeartRateBpm ?? null,
    name: input.name ?? null,
    source: input.source,
    sourceKey: input.sourceKey,
    note: input.note ?? null,
  };
  const outcome = db.transaction(tx => {
    const existing = tx.select().from(completedActivities).where(and(
      eq(completedActivities.userId, userId),
      eq(completedActivities.source, input.source!),
      eq(completedActivities.sourceKey, input.sourceKey!),
    )).get();
    if (!existing) {
      const inserted = tx.insert(completedActivities).values({ id: crypto.randomUUID(), ...values })
        .onConflictDoNothing().returning({ id: completedActivities.id }).get();
      if (inserted) return { status: "imported" as const, id: inserted.id };
      throw new Error("Activity could not be imported");
    }
    const updateValues = {
      ...values,
      timezone: existing.timezone,
      localDate: localDateAt(Date.parse(startedAt), existing.timezone),
      note: input.note === undefined ? existing.note : input.note,
    };
    const fields: (keyof typeof values)[] = [
      "activityType", "startedAt", "localDate", "timezone", "durationSeconds",
      "movingDurationSeconds", "distanceMeters", "elevationGainMeters",
      "averageHeartRateBpm", "maxHeartRateBpm", "name", "note",
    ];
    if (fields.every(field => existing[field] === updateValues[field])) {
      return { status: "unchanged" as const, id: existing.id };
    }
    tx.update(completedActivities).set(updateValues).where(and(
      eq(completedActivities.id, existing.id),
      eq(completedActivities.userId, userId),
      eq(completedActivities.source, input.source!),
      eq(completedActivities.sourceKey, input.sourceKey!),
    )).run();
    return { status: "updated" as const, id: existing.id };
  });
  const row = db.select().from(completedActivities).where(eq(completedActivities.id, outcome.id)).get();
  if (!row) throw new Error("Activity could not be read after import");
  return { status: outcome.status, record: fromRow(row) };
}

export function getCompletedActivities(db: FootonDb, userId: string, range: CompletedActivityRange, limit?: number): CompletedActivity[] {
  const startDate = validateDate(range.startDate);
  const endDate = validateDate(range.endDate);
  if (startDate > endDate) throw new Error("startDate must not be after endDate");
  if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1)) throw new Error("limit must be a positive integer");
  const conditions = [
    eq(completedActivities.userId, userId),
    gte(completedActivities.localDate, startDate),
    lte(completedActivities.localDate, endDate),
  ];
  if (range.activityType) conditions.push(eq(completedActivities.activityType, range.activityType));
  const query = db.select().from(completedActivities).where(and(...conditions))
    .orderBy(asc(completedActivities.startedAt), asc(completedActivities.activityType), asc(completedActivities.id));
  return (limit === undefined ? query : query.limit(limit)).all().map(fromRow);
}

export function countCompletedActivities(db: FootonDb, userId: string): number {
  return db.select({ count: sql<number>`count(*)` }).from(completedActivities)
    .where(eq(completedActivities.userId, userId)).get()?.count ?? 0;
}

export function getLatestCompletedActivity(db: FootonDb, userId: string): CompletedActivity | undefined {
  const row = db.select().from(completedActivities)
    .where(eq(completedActivities.userId, userId))
    .orderBy(desc(completedActivities.startedAt))
    .limit(1)
    .get();
  return row ? fromRow(row) : undefined;
}

export function summarizeTrainingWeek(db: FootonDb, userId: string, timezone: string, weekOf = localDateAt(Date.now(), timezone)) {
  const startDate = mondayOf(validateDate(weekOf));
  const endDate = addDays(startDate, 6);
  const runs = getCompletedActivities(db, userId, { startDate, endDate, activityType: "run" });
  const distances = runs.flatMap(row => row.distanceMeters === null ? [] : [row.distanceMeters]);
  const movingTimes = runs.flatMap(row => { const moving = usableMovingSeconds(row); return moving === null ? [] : [moving]; });
  return {
    startDate, endDate, timezone,
    runs: runs.length,
    runDays: new Set(runs.map(row => row.localDate)).size,
    garminRuns: runs.filter(row => row.source === "garmin").length,
    elapsedSeconds: runs.reduce((sum, row) => sum + row.durationSeconds, 0),
    knownDistanceMeters: distances.length ? distances.reduce((sum, meters) => sum + meters, 0) : null,
    runsWithDistance: distances.length,
    knownMovingSeconds: movingTimes.length ? movingTimes.reduce((sum, seconds) => sum + seconds, 0) : null,
    runsWithMovingTime: movingTimes.length,
  };
}

/** Totals over any date range; per-activity records stay in getCompletedActivities. */
export function summarizeTrainingRange(db: FootonDb, userId: string, range: CompletedActivityRange) {
  const activities = getCompletedActivities(db, userId, range);
  const byType = Object.fromEntries(ACTIVITY_TYPES.map(type => [type, 0])) as Record<typeof ACTIVITY_TYPES[number], number>;
  const activeDays = new Set<string>();
  let elapsedSeconds = 0, movingSeconds = 0, distanceMeters = 0, elevationGainMeters = 0;
  let activitiesWithDistance = 0, activitiesWithMovingTime = 0;
  let pacedSeconds = 0, pacedMeters = 0;
  let heartRateSum = 0, heartRateCount = 0, maxHeartRateBpm: number | null = null;
  for (const row of activities) {
    byType[row.activityType]++;
    activeDays.add(row.localDate);
    elapsedSeconds += row.durationSeconds;
    const moving = usableMovingSeconds(row);
    if (moving !== null) { movingSeconds += moving; activitiesWithMovingTime++; }
    if (row.distanceMeters !== null) { distanceMeters += row.distanceMeters; activitiesWithDistance++; }
    if (paceSecondsPerKm(row) !== null) {
      pacedSeconds += moving!;
      pacedMeters += row.distanceMeters!;
    }
    if (row.elevationGainMeters !== null) elevationGainMeters += row.elevationGainMeters;
    if (row.averageHeartRateBpm !== null) { heartRateSum += row.averageHeartRateBpm; heartRateCount++; }
    if (row.maxHeartRateBpm !== null) maxHeartRateBpm = Math.max(maxHeartRateBpm ?? 0, row.maxHeartRateBpm);
  }
  return {
    startDate: range.startDate,
    endDate: range.endDate,
    activityType: range.activityType ?? null,
    activities: activities.length,
    activeDays: activeDays.size,
    byType,
    elapsedSeconds,
    movingSeconds,
    distanceMeters,
    elevationGainMeters,
    activitiesWithDistance,
    activitiesWithMovingTime,
    averagePaceSecondsPerKm: pacedMeters > 0 ? pacedSeconds / (pacedMeters / 1000) : null,
    averageHeartRateBpm: heartRateCount ? Math.round(heartRateSum / heartRateCount) : null,
    maxHeartRateBpm,
  };
}
