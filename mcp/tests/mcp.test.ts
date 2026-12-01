import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { addAthlete, addSenderMapping, openStorage, migrateStorage, saveSettings } from "@footon/storage";

const localDateAt = (timestamp: number, timeZone: string) =>
  Temporal.Instant.fromEpochMilliseconds(timestamp).toZonedDateTimeISO(timeZone).toPlainDate().toString();

async function host(two = true) {
  const directory = mkdtempSync(join(tmpdir(), "footon-mcp-"));
  const packageRoot = fileURLToPath(new URL("../", import.meta.url));
  const databasePath = join(directory, "foot.sqlite");
  const configPath = join(directory, "settings.json");
  migrateStorage(databasePath);
  const storage = openStorage(databasePath);
  try {
    addAthlete(storage.db, { id: "alex", name: "Alex", timezone: "America/Chicago" });
    addSenderMapping(storage.db, "alex", "+15551234567");
    if (two) {
      addAthlete(storage.db, { id: "sam", name: "Sam", timezone: "America/Los_Angeles" });
      addSenderMapping(storage.db, "sam", "+15559876543");
      saveSettings({ version: 1, finalSurge: {
        alex: { email: "alex@example.test", password: "test-secret-one" },
        sam: { email: "sam@example.test", password: "test-secret-two" },
      } }, directory);
    }
  } finally { storage.close(); }
  const child = Bun.spawn([process.execPath, "--no-env-file", "run", "mcp"], {
    cwd: join(packageRoot, ".."), stdin: "pipe", stdout: "pipe", stderr: "pipe",
    env: { ...process.env, FOOTON_HOME: directory, FOOTON_DB_PATH: databasePath },
  });
  const pending = new Map<number, (value: any) => void>();
  let sequence = 0, buffer = "";
  const reader = (async () => {
    for await (const chunk of child.stdout) {
      buffer += new TextDecoder().decode(chunk);
      let end: number;
      while ((end = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
        if (!line.trim()) continue;
        const message = JSON.parse(line); pending.get(message.id)?.(message);
      }
    }
  })();
  const rpc = (method: string, params: unknown) => new Promise<any>((resolve, reject) => {
    const id = ++sequence;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error("MCP response timed out: " + method)); }, 3000);
    pending.set(id, response => {
      pending.delete(id); clearTimeout(timer);
      if (response.error) reject(new Error(response.error.message));
      else resolve(response.result);
    });
    void Promise.resolve(child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n")).catch(reject);
  });
  const close = async () => { child.kill(); await child.exited; await reader; rmSync(directory, { recursive: true, force: true }); };
  try {
    await rpc("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "1" } });
    await child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
    return { rpc, databasePath, configPath, home: directory, close,
      call: (name: string, args: unknown, senderId?: string) => rpc("tools/call", {
        name, arguments: args,
        ...(senderId ? { _meta: { "com.hermarium/trusted-sender": { platform: "bluebubbles", chatType: "dm", senderId } } } : {}),
      }) };
  } catch (error) { await close(); throw error; }
}
test("full MCP resolves only trusted senders and enforces per-user nutrition ownership", async () => {
  const h = await host();
  const value = (result: any) => JSON.parse(result.content[0].text);
  try {
    const tools = (await h.rpc("tools/list", {})).tools.map((tool: any) => tool.name);
    expect((await import("node:fs")).statSync(h.configPath).mode & 0o777).toBe(0o600);
    expect(tools.sort()).toEqual(["search_foods", "get_food_nutrients", "log_food", "update_entry", "delete_entry", "daily_nutrition_summary", "getWeeklyTrainingPlan", "getUpcomingWorkouts", "getWorkoutForDate", "refreshTrainingPlan", "record_observation", "get_observations", "get_vitals_summary", "get_athlete_profile", "get_completed_activities", "get_weekly_training_summary", "get_activity_detail", "get_training_metrics"].sort());
    const storage = openStorage(h.databasePath), entryId = crypto.randomUUID();
    storage.sqlite.query("INSERT INTO food_logs VALUES (?,?,?,?,?,?,?)").run(entryId, "alex", 9, "Apple", 100, "2026-10-20T15:00:00.000Z", JSON.stringify({ caloriesKcal: 100, proteinG: 5, carbohydratesG: 20, fatG: 1, fiberG: 3, sodiumMg: 0 }));
    storage.close();
    expect((await h.call("daily_nutrition_summary", { date: "2026-10-20" }, "+15551234567")).content[0].text).toContain('"entry_count": 1');
    expect(value(await h.call("daily_nutrition_summary", { date: "2026-10-20" }, "+15559876543"))).toMatchObject({ timezone: "America/Los_Angeles", totals: { entry_count: 0 }, entries: [] });
    expect((await h.call("daily_nutrition_summary", { date: "2026-10-20" })).isError).toBe(true);
    expect((await h.call("daily_nutrition_summary", { date: "2026-10-20", userId: "alex" }, "+15559876543")).isError).toBe(true);
    expect(value(await h.call("delete_entry", { entryId }, "+15559876543"))).toMatchObject({ success: false, error: { code: "forbidden" } });
    expect(value(await h.call("delete_entry", { entryId }, "+15551234567"))).toMatchObject({ success: true });
    expect((await h.call("daily_nutrition_summary", { date: "2026-10-20" }, "+15550000000")).isError).toBe(true);
    const verified = openStorage(h.databasePath);
    expect(verified.sqlite.query("SELECT count(*) AS count FROM users").get()).toEqual({ count: 2 });
    expect(verified.sqlite.query("SELECT count(*) AS count FROM food_logs WHERE user_id='unknown'").get()).toEqual({ count: 0 });
    verified.close();
  } finally { await h.close(); }
}, 10000);
test("training results are resolved and scoped to the trusted sender", async () => {
  const h = await host();
  try {
    const storage = openStorage(h.databasePath);
    const now = new Date().toISOString();
    const snapshot = (name: string, timezone: string) => JSON.stringify([{ date: localDateAt(Date.now(), timezone), name, description: null, status: "planned", isRace: null, activities: [] }]);
    for (const [id, name, timezone] of [["alex", "Alex private plan", "America/Chicago"], ["sam", "Sam private plan", "America/Los_Angeles"]])
      storage.sqlite.query(`INSERT INTO training_accounts (user_id, provider, account_id, credential_ref, snapshot_json, start_date, end_date, synced_at, refresh_version)
        VALUES (?, 'final-surge', ?, ?, ?, '2000-01-01', '2099-12-31', ?, 0)`)
        .run(id, `cached-${id}`, id, snapshot(name, timezone), now);
    storage.close();
    const value = (result: any) => JSON.parse(result.content[0].text);
    expect(value(await h.call("getWeeklyTrainingPlan", {}, "+15551234567")).workouts[0].name).toBe("Alex private plan");
    expect(value(await h.call("getWeeklyTrainingPlan", {}, "+15559876543")).workouts[0].name).toBe("Sam private plan");
    expect((await h.call("getWeeklyTrainingPlan", { userId: "alex" }, "+15559876543")).isError).toBe(true);
  } finally { await h.close(); }
}, 10000);

test("Vitals tools record only manual observations and keep each trusted user's data separate", async () => {
  const h = await host();
  const value = (result: any) => JSON.parse(result.content[0].text);
  try {
    const recorded = await h.call("record_observation", {
      metric: "body_weight", value: 68, unit: "kg", observedAt: "2026-10-20T15:00:00Z",
    }, "+15551234567");
    expect(value(recorded)).toMatchObject({ metric: "body_weight", value: 68, unit: "kg", source: "manual", localDate: "2026-10-20" });
    expect(value(recorded)).not.toHaveProperty("userId");
    const aliceRows = value(await h.call("get_observations", { startDate: "2026-10-20", endDate: "2026-10-20" }, "+15551234567"));
    expect(aliceRows).toHaveLength(1);
    expect(value(await h.call("get_observations", { startDate: "2026-10-20", endDate: "2026-10-20" }, "+15559876543"))).toEqual([]);
    expect(value(await h.call("get_vitals_summary", { startDate: "2026-10-20", endDate: "2026-10-20" }, "+15551234567")).metrics.body_weight)
      .toMatchObject({ sampleCount: 1, mean: 68, status: "insufficient_data" });
    expect((await h.call("record_observation", {
      metric: "body_weight", value: 68, unit: "lb", userId: "alex",
    }, "+15551234567")).isError).toBe(true);
    expect((await h.call("record_observation", {
      metric: "body_weight", value: 68, unit: "lb",
    }, "+15551234567")).isError).toBe(true);
    expect((await h.call("get_observations", { startDate: "2026-10-20", endDate: "2026-10-20" })).isError).toBe(true);
    expect((await h.call("get_vitals_summary", { startDate: "2026-10-20", endDate: "2026-10-20" }, "+15550000000")).isError).toBe(true);
  } finally { await h.close(); }
}, 10000);

test("training evidence is bounded, deterministic, and scoped to the trusted sender", async () => {
  const h = await host();
  try {
    const storage = openStorage(h.databasePath);
    storage.sqlite.query("INSERT INTO athlete_profiles VALUES (?,?,?)").run("alex", JSON.stringify({ goals: [{ description: "Finish a marathon" }], personalRecords: [{ event: "5k", durationSeconds: 1200 }] }), "2026-10-20T16:00:00.000Z");
    const insert = storage.sqlite.query(`INSERT INTO completed_activities
      (id,user_id,activity_type,started_at,local_date,timezone,duration_seconds,distance_meters,source)
      VALUES (?,?,'run',?,?,'America/Chicago',?,?,'manual')`);
    for (const [id, user, date, seconds, meters] of [
      ["r1", "alex", "2026-10-19", 1200, 4000], ["r2", "alex", "2026-10-20", 1800, null],
      ["r3", "sam", "2026-10-20", 800, 1000], ["r4", "alex", "2026-10-26", 1000, 3000],
    ] as const) {
      const instant = `${date}T16:00:00.000Z`;
      insert.run(id, user, instant, date, seconds, meters);
    }
    storage.close();
    const alex = "+15551234567", sam = "+15559876543";
    const value = (result: any) => JSON.parse(result.content[0].text);
    const profile = value(await h.call("get_athlete_profile", {}, alex));
    expect(profile).toMatchObject({ goals: [{ description: "Finish a marathon" }], personalRecords: [{ event: "5k", durationSeconds: 1200 }] });
    expect(profile).not.toHaveProperty("userId");
    expect(value(await h.call("get_athlete_profile", {}, sam))).toBeNull();
    const range = { startDate: "2026-10-19", endDate: "2026-10-25" };
    const listing = value(await h.call("get_completed_activities", { ...range, limit: 1 }, alex));
    expect(listing).toMatchObject({ truncated: true, activities: [{ id: "r1" }] });
    expect(listing.activities[0]).not.toHaveProperty("userId");
    expect((await h.call("get_completed_activities", { ...range, endDate: "2028-10-25" }, alex)).isError).toBe(true);
    expect((await h.call("get_weekly_training_summary", { weekOf: "2026-10-20" })).isError).toBe(true);
    const week = value(await h.call("get_weekly_training_summary", { weekOf: "2026-10-20" }, alex));
    expect(week).toMatchObject({ ...range, runs: 2, runDays: 2, elapsedSeconds: 3000, knownDistanceMeters: 4000, runsWithDistance: 1 });
    expect(week.garminSync.activities).toMatchObject({ status: "unattempted", uncovered: [range] });

    // The CLI training-week command must report the same evidence from the same database.
    const cli = Bun.spawnSync([process.execPath, "--no-env-file", fileURLToPath(new URL("../../cli/src/index.ts", import.meta.url)),
      "training", "week", "--athlete", "alex", "--week-of", "2026-10-20", "--json"], {
      env: { ...process.env, FOOTON_HOME: h.home, FOOTON_DB_PATH: h.databasePath },
      stdin: "ignore", stdout: "pipe", stderr: "pipe",
    });
    expect(cli.stderr.toString(), cli.stdout.toString()).toBe("");
    const { garminSync, ...mcpWeek } = week;
    const cliResult: unknown = JSON.parse(cli.stdout.toString());
    const { garmin, ...cliWeek } = cliResult as Record<string, unknown>;
    expect(cliWeek).toEqual(mcpWeek);
    expect(garmin).toEqual(garminSync.activities);
  } finally { await h.close(); }
}, 10000);


test("one athlete works without provider settings; missing configuration cannot mutate local reads", async () => {
  const h = await host(false);
  try {
    expect(existsSync(h.configPath)).toBe(false);
    const result = await h.call("get_athlete_profile", {}, "+15551234567");
    expect(JSON.parse(result.content[0].text)).toBeNull();
    const unavailable = await h.call("search_foods", { query: "oats" });
    expect(unavailable.isError).toBe(true);
    expect(unavailable.content[0].text).toContain("not configured");
    const storage = openStorage(h.databasePath);
    try { expect(storage.sqlite.query("SELECT count(*) AS count FROM users").get()).toEqual({ count: 1 }); }
    finally { storage.close(); }
  } finally { await h.close(); }
}, 10000);

test("activity detail and training metrics stay bounded and sender-scoped", async () => {
  const h = await host();
  const value = (result: any) => JSON.parse(result.content[0].text);
  try {
    const storage = openStorage(h.databasePath);
    const senders = new Map((storage.sqlite.query("SELECT user_id, external_id FROM identities").all() as { user_id: string; external_id: string }[])
      .map(row => [row.user_id, row.external_id]));
    const id = crypto.randomUUID();
    storage.sqlite.query("INSERT INTO completed_activities (id,user_id,activity_type,started_at,local_date,timezone,duration_seconds,moving_duration_seconds,distance_meters,elevation_gain_meters,average_heart_rate_bpm,max_heart_rate_bpm,name,source,source_key,note) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
      .run(id, "alex", "run", "2026-11-29T15:00:00.000Z", "2026-11-29", "America/Chicago", 3600, 3500, 10000, null, 140, 170, "Long run", "garmin", "garmin:activity:1", null);
    storage.sqlite.query("INSERT INTO activity_details (activity_id,laps_json,zones_json,weather_json,enriched_at) VALUES (?,?,?,?,?)")
      .run(id, JSON.stringify([{ index: 1, distanceMeters: 1000, durationSeconds: 300 }]), JSON.stringify({ heartRate: [{ zone: 1, seconds: 600 }], power: [] }), null, "2026-11-29T16:00:00.000Z");
    storage.sqlite.query("INSERT INTO vitals_observations (id,user_id,metric,value_num,unit,observed_at,local_date,timezone,source,source_key,note) VALUES (?,?,?,?,?,?,?,?,?,?,?)")
      .run(crypto.randomUUID(), "alex", "vo2max", 65.6, "ml/kg/min", "2026-11-29T18:00:00.000Z", "2026-11-29", "America/Chicago", "garmin", "garmin:vo2max:2026-11-29", null);
    storage.close();

    const alex = senders.get("alex");
    const detail = value(await h.call("get_activity_detail", {}, alex));
    expect(detail.activity).toMatchObject({ name: "Long run", distanceMeters: 10000 });
    expect(detail.detail.laps).toHaveLength(1);
    expect(detail.detail.lapsTruncated).toBe(false);
    expect(detail.detail.zones.heartRate).toEqual([{ zone: 1, seconds: 600 }]);

    const metrics = value(await h.call("get_training_metrics", {}, alex));
    expect(metrics.vo2max).toMatchObject({ metric: "vo2max", value: 65.6, unit: "ml/kg/min" });
    expect(metrics.training_readiness).toBeNull();

    expect(value(await h.call("get_activity_detail", {}, senders.get("sam")))).toBeNull();
  } finally { await h.close(); }
});
