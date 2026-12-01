import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addAthlete, migrateDatabase, openStorage, saveSettings, type StorageConnection } from "@footon/storage";
import { recordCompletedActivity } from "@footon/blocks";
import { FoodDataCentralClient } from "@footon/fuel";
import { createFoodClient, getTrainingEvidence, getTrainingPlan } from "../src/index";

const homes: string[] = [], connections: StorageConnection[] = [];
afterEach(() => {
  for (const path of homes.splice(0)) rmSync(path, { recursive: true, force: true });
  for (const connection of connections.splice(0)) connection.close();
});
function fixture(settings?: { fdcApiKey?: string; finalSurge?: Record<string, { email: string; password: string }> }) {
  const home = mkdtempSync(join(tmpdir(), "footon-app-"));
  homes.push(home);
  const storage = openStorage(":memory:");
  connections.push(storage);
  migrateDatabase(storage.db);
  const athlete = addAthlete(storage.db, { id: "alex", name: "Alex", timezone: "UTC" });
  if (settings) saveSettings({ version: 1, finalSurge: settings.finalSurge ?? {}, ...(settings.fdcApiKey ? { fdcApiKey: settings.fdcApiKey } : {}) }, home);
  return { home, db: storage.db, sqlite: storage.sqlite, athlete, ctx: { db: storage.db, home, now: () => new Date("2026-10-21T12:00:00.000Z") } };
}
const offline = (() => { throw new Error("provider request"); }) as unknown as typeof fetch;

test("training evidence combines the week with Garmin coverage and makes no provider request", () => {
  const x = fixture({ finalSurge: { alex: { email: "alex@example.test", password: "fixture-password" } } });
  recordCompletedActivity(x.db, "alex", "UTC", { activityType: "run", startedAt: "2026-10-19T06:00:00.000Z", durationSeconds: 1200, distanceMeters: 4000 });
  recordCompletedActivity(x.db, "alex", "UTC", { activityType: "run", startedAt: "2026-10-20T06:00:00.000Z", durationSeconds: 1800 });
  const original = globalThis.fetch;
  globalThis.fetch = offline;
  try {
    const evidence = getTrainingEvidence(x.ctx, x.athlete, "2026-10-20");
    expect(evidence.week).toMatchObject({
      startDate: "2026-10-19", endDate: "2026-10-25", timezone: "UTC",
      runs: 2, runDays: 2, elapsedSeconds: 3000, knownDistanceMeters: 4000, runsWithDistance: 1,
    });
    expect(evidence.garmin).toEqual({
      status: "unattempted", covered: false, lastAttemptAt: null, latestWindow: null,
      uncovered: [{ startDate: "2026-10-19", endDate: "2026-10-25" }],
    });
  } finally { globalThis.fetch = original; }
});

test("training plan serves a fresh cache without a provider request and rejects unconfigured athletes", async () => {
  const x = fixture({ finalSurge: { alex: { email: "alex@example.test", password: "fixture-password" } } });
  const today = Temporal.Now.plainDateISO("UTC").toString();
  x.sqlite.query(`INSERT INTO training_accounts (user_id, provider, account_id, credential_ref, snapshot_json, start_date, end_date, synced_at, refresh_version)
    VALUES (?, 'final-surge', ?, ?, ?, '2000-01-01', '2099-12-31', ?, 1)`)
    .run("alex", "account-alex", "alex",
      JSON.stringify([{ date: today, name: "Cached workout", description: null, status: "planned", isRace: null, activities: [] }]),
      new Date().toISOString());
  const plan = await getTrainingPlan(x.ctx, x.athlete, "week", offline);
  expect(plan).toMatchObject({ provider: "final-surge", timezone: "UTC", stale: false, warning: null });
  expect(plan.workouts.map(workout => workout.name)).toEqual(["Cached workout"]);
  const unconfigured = addAthlete(x.db, { id: "sam", name: "Sam", timezone: "UTC" });
  await expect(getTrainingPlan(x.ctx, unconfigured, "week", offline)).rejects.toThrow("Training provider not configured");
});

test("food clients stay optional without credentials unless the caller requires them", () => {
  const missing = fixture();
  expect(createFoodClient(missing.ctx, { required: false })).toBeUndefined();
  expect(() => createFoodClient(missing.ctx, { required: true })).toThrow("USDA FoodData Central is not configured");
  const configured = fixture({ fdcApiKey: "fixture-key" });
  expect(createFoodClient(configured.ctx, { required: false })).toBeInstanceOf(FoodDataCentralClient);
});
