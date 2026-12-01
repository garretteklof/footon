import { summarizeTrainingWeek, trainingPlan } from "@footon/blocks";
import { FoodDataCentralClient } from "@footon/fuel";
import { finalSurgeCredentials, getSyncFreshness, loadSettings, type Athlete, type FootonDb } from "@footon/storage";

export type AppContext = { db: FootonDb; home: string; now: () => Date };
export type TrainingPlanQuery = Parameters<typeof trainingPlan>[2];

/** Logged training for one local week plus the Garmin query coverage for that same week. Offline: reads SQLite only. */
export function getTrainingEvidence(ctx: AppContext, athlete: Athlete, weekOf?: string) {
  const week = summarizeTrainingWeek(ctx.db, athlete.id, athlete.timezone, weekOf);
  return { week, garmin: getSyncFreshness(ctx.db, athlete.id, "garmin", "activities", week) };
}

/** Final Surge plan through the existing cache/refresh semantics; provider credentials come from the invocation's home. */
export function getTrainingPlan(ctx: AppContext, athlete: Athlete, query: TrainingPlanQuery, http: typeof fetch = fetch) {
  const credentials = finalSurgeCredentials(loadSettings(ctx.home), athlete.id);
  return trainingPlan(ctx.db, { ...athlete, training: credentials && { provider: "final-surge" as const, ...credentials } }, query, http);
}

/** USDA client for the resolved home; `required` is false only for edits that can stay offline. */
export function createFoodClient(ctx: Pick<AppContext, "home">, options: { required: true }): FoodDataCentralClient;
export function createFoodClient(ctx: Pick<AppContext, "home">, options: { required: false }): FoodDataCentralClient | undefined;
export function createFoodClient(ctx: Pick<AppContext, "home">, { required }: { required: boolean }) {
  const key = loadSettings(ctx.home).fdcApiKey;
  if (key) return new FoodDataCentralClient(key);
  if (required) throw new Error("USDA FoodData Central is not configured; run footon integrations fdc set");
  return undefined;
}
