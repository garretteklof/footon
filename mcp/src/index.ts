import { McpServer } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import * as z from "zod/v4";
import { analyzeWorkout, compareWorkouts, createFoodClient, findSimilarWorkouts, getTrainingEvidence, getTrainingPlan, getTrainingTrends } from "@footon/app";
import { resolveTrustedSender } from "./identity";
import { openStorage, resolveFootonHome, type Athlete } from "@footon/storage";
import { dailySummary, deleteEntry, logFood, updateEntry } from "@footon/fuel";
import { ACTIVITY_TYPES, getActivityDetail, getAthleteProfile, getCompletedActivities, getCompletedActivity, getLatestCompletedActivity } from "@footon/blocks";
import { getLatestObservation, getObservations, observationInputSchema, recordObservation, summarizeVitals, VITALS_METRICS } from "@footon/vitals";

const storage = openStorage();
const db = storage.db;
const app = { db, home: resolveFootonHome(), now: () => new Date() };
const server = new McpServer({ name: "footon", version: "0.1.0" });

async function result(work: () => unknown) {
  try {
    const value = await work();
    if (value !== null && typeof value === "object" && "success" in value && value.success === false) {
      const failure = value as { error?: { message?: unknown } };
      throw new Error(typeof failure.error?.message === "string" ? failure.error.message : "Request failed");
    }
    return { content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }] };
  } catch (error) {
    return {
      isError: true,
      content: [{
        type: "text" as const,
        text: error instanceof Error ? error.message : "Request failed",
      }],
    };
  }
}

function forSender(
  ctx: { mcpReq: { _meta?: Record<string, unknown> } },
  work: (user: Athlete) => unknown,
) {
  return result(() => {
    const identity = ctx.mcpReq._meta?.["com.hermarium/trusted-sender"];
    return work(resolveTrustedSender(db, identity));
  });
}

server.registerTool("get_weekly_training_plan", {
  description: "Current Monday–Sunday training week for the trusted requesting iMessage sender. May contact the provider when the cache is stale; check stale and unknown statuses.",
  inputSchema: z.object({}).strict(),
}, (_args, ctx) => forSender(ctx, user => getTrainingPlan(app, user, "week")));

server.registerTool("get_upcoming_workouts", {
  description: "Upcoming workouts for the trusted requesting iMessage sender, including today, completed and unknown statuses. May contact the provider when the cache is stale.",
  inputSchema: z.object({ days: z.number().int().min(1).max(90).default(14) }).strict(),
}, ({ days }, ctx) => forSender(ctx, user => getTrainingPlan(app, user, { days })));

server.registerTool("get_workout_for_date", {
  description: "All workouts on a local date for the trusted requesting iMessage sender. May fetch only that date from the provider when it is outside the active planning cache.",
  inputSchema: z.object({ date: z.string() }).strict(),
}, ({ date }, ctx) => forSender(ctx, user => getTrainingPlan(app, user, { date })));

server.registerTool("refresh_training_plan", {
  description: "Refresh current and following training weeks for the trusted requesting iMessage sender. This may contact the provider.",
  inputSchema: z.object({}).strict(),
}, (_args, ctx) => forSender(ctx, user => getTrainingPlan(app, user, "refresh")));

server.registerTool("get_athlete_profile", {
  description: "Read the trusted sender's running background, preferences, goals, personal records, and target races. Returns null if no profile is stored.",
  inputSchema: z.object({}).strict(),
}, (_args, ctx) => forSender(ctx, user => {
  const profile = getAthleteProfile(db, user.id);
  return profile ? withoutUserId(profile) : null;
}));

server.registerTool("get_completed_activities", {
  description: "List the trusted sender's completed activity summaries, oldest first, for up to 90 inclusive local dates. Narrow the range if truncated. Does not return laps or match planned workouts.",
  inputSchema: z.object({
    startDate: z.iso.date(), endDate: z.iso.date(),
    activityType: z.enum(ACTIVITY_TYPES).optional(), limit: z.number().int().min(1).max(100).default(50),
  }).strict().refine(({ startDate, endDate }) => startDate <= endDate
    && Temporal.PlainDate.compare(endDate, Temporal.PlainDate.from(startDate).add({ days: 89 })) <= 0,
  "Choose an ordered range of at most 90 dates"),
}, ({ limit, ...range }, ctx) => forSender(ctx, user => {
  const rows = getCompletedActivities(db, user.id, range, limit + 1);
  return { ...range, activities: rows.slice(0, limit).map(withoutUserId), truncated: rows.length > limit };
}));

server.registerTool("get_weekly_training_summary", {
  description: "Summarize logged runs for the trusted sender's Monday–Sunday week, with known-value counts and Garmin activity query coverage for that week. Coverage does not establish that the device recorded every run.",
  inputSchema: z.object({ weekOf: z.iso.date().optional() }).strict(),
}, ({ weekOf }, ctx) => forSender(ctx, user => {
  const { week, garmin } = getTrainingEvidence(app, user, weekOf);
  return { ...week, garmin };
}));

server.registerTool("get_activity_detail", {
  description: "Read the trusted sender's activity with Garmin laps, heart-rate and power zone times, and weather. Uses the latest activity when activityId is omitted. Laps are capped at 200; detail is null until enrichment runs.",
  inputSchema: z.object({ activityId: z.string().uuid().optional() }).strict(),
}, ({ activityId }, ctx) => forSender(ctx, user => {
  const activity = activityId === undefined ? getLatestCompletedActivity(db, user.id) : getCompletedActivity(db, user.id, activityId);
  if (!activity) return null;
  const detail = getActivityDetail(db, user.id, activity.id);
  return {
    activity: withoutUserId(activity),
    detail: detail === undefined ? null : {
      ...detail,
      laps: detail.laps.slice(0, 200),
      lapsTruncated: detail.laps.length > 200,
    },
  };
}));

server.registerTool("get_training_metrics", {
  description: "Latest imported Garmin VO2 max and training-readiness scores for the trusted sender, with observation dates. Returns null for a metric that has not been imported.",
  inputSchema: z.object({}).strict(),
}, (_args, ctx) => forSender(ctx, user => {
  const latest = (metric: "vo2max" | "training_readiness") => {
    const observation = getLatestObservation(db, user.id, metric, "garmin");
    return observation === undefined ? null : {
      metric: observation.metric, value: observation.value, unit: observation.unit,
      localDate: observation.localDate, observedAt: observation.observedAt, source: observation.source,
    };
  };
  return { vo2max: latest("vo2max"), training_readiness: latest("training_readiness") };
}));

const trainingTrendsInput = z.object({
  startDate: z.iso.date().optional(), endDate: z.iso.date().optional(), bucket: z.enum(["week", "month"]).default("week"),
}).strict().refine(({ startDate, endDate }) => {
  if (startDate === undefined || endDate === undefined) return startDate === undefined && endDate === undefined;
  return startDate <= endDate && Temporal.PlainDate.from(startDate).until(endDate).days <= 365;
}, "Provide an ordered range of at most 366 inclusive dates, or omit both dates");

server.registerTool("get_training_trends", {
  description: "Read-only running volume, rolling windows, provider-reported intensity schemes, physiology baselines, and query coverage for the trusted sender. Coverage is not proof of complete training; at most 366 requested dates.",
  inputSchema: trainingTrendsInput,
}, ({ startDate, endDate, bucket }, ctx) => forSender(ctx, user => {
  const trends = getTrainingTrends(app, user, { startDate, endDate, bucket });
  const capSchemes = (axis: typeof trends.intensity.heartRate) => ({
    ...axis, schemeCount: axis.schemes.length, schemesTruncated: axis.schemes.length > 5, schemes: axis.schemes.slice(0, 5),
  });
  return { ...trends, intensity: { ...trends.intensity, heartRate: capSchemes(trends.intensity.heartRate), power: capSchemes(trends.intensity.power) } };
}));

server.registerTool("analyze_workout", {
  description: "Analyze one stored run for the trusted sender. Split patterns are limited evidence-based inferences, not workout intent; missing or incomplete detail remains unknown. At most 20 segments are returned, but classification uses all stored laps.",
  inputSchema: z.object({ activityId: z.string().uuid().optional() }).strict(),
}, ({ activityId }, ctx) => forSender(ctx, user => {
  const analysis = analyzeWorkout(app, user, { activityId });
  if (!analysis || analysis.status !== "available") return analysis;
  const segments = analysis.structure.segments;
  return { ...analysis, structure: { ...analysis.structure, segments: segments.slice(0, 20), segmentCount: segments.length, segmentsTruncated: segments.length > 20 } };
}));

server.registerTool("find_similar_workouts", {
  description: "Rank prior same-source runs by distance, terrain, and inferred split shape for the trusted sender. Pace is shown as an outcome, not a ranking input; at most 10 matches.",
  inputSchema: z.object({ activityId: z.string().uuid(), limit: z.number().int().min(1).max(10).default(5) }).strict(),
}, ({ activityId, limit }, ctx) => forSender(ctx, user => findSimilarWorkouts(app, user, { activityId, limit })));

server.registerTool("compare_workouts", {
  description: "Compare two stored runs owned by the trusted sender using signed descriptive differences. No causal fitness claim; later references are descriptive, and lap sequences are omitted.",
  inputSchema: z.object({ activityId: z.string().uuid(), againstId: z.string().uuid() }).strict(),
}, ({ activityId, againstId }, ctx) => forSender(ctx, user => {
  const comparison = compareWorkouts(app, user, { activityId, againstId });
  if (!comparison) return null;
  const omitSegments = (structure: typeof comparison.structures.target) => {
    const { segments, ...summary } = structure;
    return { ...summary, segmentCount: segments.length };
  };
  return { ...comparison, structures: { target: omitSegments(comparison.structures.target), reference: omitSegments(comparison.structures.reference) } };
}));

server.registerTool("search_foods", {
  description: "Search USDA FoodData Central by food name or phrase.",
  inputSchema: z.object({
    query: z.string().min(1).max(200),
    pageSize: z.number().int().min(1).max(50).default(10),
  }),
}, ({ query, pageSize }) => result(() => createFoodClient(app, { required: true }).searchFoods(query, pageSize)));

server.registerTool("get_food_nutrients", {
  description: "Retrieve selected USDA nutrient values per 100 g.",
  inputSchema: z.object({ fdcId: z.number().int().positive() }),
}, ({ fdcId }) => result(() => createFoodClient(app, { required: true }).getFoodNutrients(fdcId)));

server.registerTool("log_food", {
  description: "Log grams consumed and a historical USDA nutrient snapshot for the trusted requesting iMessage sender.",
  inputSchema: z.object({
    fdcId: z.number().int().positive(),
    quantityG: z.number().positive(),
    consumedAt: z.string().datetime({ offset: true }).optional(),
  }).strict(),
}, (input, ctx) => forSender(ctx, user => logFood(db, createFoodClient(app, { required: true }), { ...input, userId: user.id })));

server.registerTool("update_entry", {
  description: "Correct the requesting iMessage sender's food entry. Quantity/time changes preserve its snapshot; changing fdcId requires an explicit USDA food selection.",
  inputSchema: z.object({
    entryId: z.string().uuid(),
    quantityG: z.number().positive().optional(),
    fdcId: z.number().int().positive().optional(),
    consumedAt: z.string().datetime({ offset: true }).optional(),
  }).strict().refine(
    input => input.quantityG !== undefined || input.fdcId !== undefined || input.consumedAt !== undefined,
    { message: "Provide at least one field to update" },
  ),
}, (input, ctx) => forSender(ctx, user => updateEntry(db, input.fdcId === undefined ? undefined : createFoodClient(app, { required: false }), { ...input, userId: user.id })));

server.registerTool("delete_entry", {
  description: "Delete one of the requesting iMessage sender's food entries.",
  inputSchema: z.object({ entryId: z.string().uuid() }).strict(),
}, ({ entryId }, ctx) => forSender(ctx, user => deleteEntry(db, user.id, entryId)));

server.registerTool("daily_nutrition_summary", {
  description: "Summarize food records for a calendar day in the requesting iMessage sender's timezone.",
  inputSchema: z.object({ date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) }).strict(),
}, ({ date }, ctx) => forSender(ctx, user => dailySummary(db, user.id, user.timezone, date)));

function withoutUserId<T extends { userId: string }>(value: T): Omit<T, "userId"> {
  const output = { ...value };
  delete (output as Partial<T>).userId;
  return output;
}

const manualObservationInputSchema = z.object({
  metric: z.enum(["body_weight", "resting_heart_rate", "hrv_rmssd", "sleep_duration", "fatigue", "soreness", "recovery"]),
  value: z.number().finite(),
  unit: z.enum(["kg", "bpm", "ms", "minutes", "score_0_10"]),
  observedAt: z.string().datetime({ offset: true }).optional(),
  note: z.string().trim().max(1000).optional(),
}).strict().superRefine((input, context) => {
  if (!observationInputSchema.safeParse({ ...input, source: "manual" }).success) {
    context.addIssue({ code: "custom", message: "Metric, value, and unit must match a supported observation" });
  }
});

const observationRangeInputSchema = z.object({
  startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  endDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  metric: z.enum(VITALS_METRICS).optional(),
  limit: z.number().int().min(1).max(1000).default(500),
}).strict();

server.registerTool("record_observation", {
  description: "Record a manually reported physiological measurement or check-in for the trusted requesting iMessage sender. Supported units: kg, bpm, ms, minutes, and score_0_10.",
  inputSchema: manualObservationInputSchema,
}, (input, ctx) => forSender(ctx, user => {
  const validated = observationInputSchema.parse({ ...input, source: "manual" });
  return withoutUserId(recordObservation(db, user.id, user.timezone, validated));
}));

server.registerTool("get_observations", {
  description: "Retrieve physiological observations for the trusted requesting iMessage sender in an inclusive local-date range. At most 1000 rows; narrow the range if truncated.",
  inputSchema: observationRangeInputSchema,
}, ({ startDate, endDate, metric, limit }, ctx) => forSender(ctx, user => {
  const rows = getObservations(db, user.id, { startDate, endDate, ...(metric ? { metric } : {}) });
  return {
    startDate, endDate, ...(metric ? { metric } : {}),
    observations: rows.slice(0, limit).map(withoutUserId),
    truncated: rows.length > limit,
  };
}));

server.registerTool("get_vitals_summary", {
  description: "Summarize physiological observations for the trusted requesting iMessage sender. Includes sample counts, means, first-to-latest changes, and insufficient-data status; it does not diagnose or calculate readiness.",
  inputSchema: z.object({
    startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    endDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  }).strict(),
}, ({ startDate, endDate }, ctx) => forSender(ctx, user => summarizeVitals(db, user.id, { startDate, endDate })));

const handle = serveStdio(() => server);
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    void handle.close();
    storage.close();
  });
}
console.error(`Footon MCP server running over stdio; SQLite: ${storage.path}`);
