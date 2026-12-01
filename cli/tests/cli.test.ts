import { claimGarmin, openStorage, releaseGarmin } from "@footon/storage";
import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { commands } from "../src/commands";
import { resultBody } from "../src/presentation";
import { failure } from "../src/terminal";

const entry = fileURLToPath(new URL("../src/index.ts", import.meta.url));
const scratch: string[] = [];
afterEach(() => { for (const path of scratch.splice(0)) rmSync(path, { recursive: true, force: true }); });
function fixture(credentials: Record<string, string> = {}) {
  const home = mkdtempSync(join(tmpdir(), "footon-cli-"));
  scratch.push(home);
  return { home, call: (...args: string[]) => {
    const out = Bun.spawnSync([process.execPath, "--no-env-file", entry, ...args], {
      env: { ...process.env, FOOTON_HOME: home, FOOTON_DB_PATH: undefined, FOOTON_FDC_API_KEY: undefined,
        FOOTON_FINAL_SURGE_EMAIL: undefined, FOOTON_FINAL_SURGE_PASSWORD: undefined, ...credentials },
      stdin: "ignore", stdout: "pipe", stderr: "pipe",
    });
    return { code: out.exitCode, stdout: out.stdout.toString(), stderr: out.stderr.toString() };
  } };
}
function success(result: ReturnType<ReturnType<typeof fixture>["call"]>): unknown {
  expect(result.stderr, result.stdout).toBe("");
  expect(result.code, result.stderr || result.stdout).toBe(0);
  return JSON.parse(result.stdout) as unknown;
}

test("training help examples use runnable activity UUIDs", () => {
  const { call } = fixture();
  for (const command of ["similar", "compare"]) {
    const help = call("training", command, "--help");
    expect(help.code).toBe(0);
    expect(help.stdout).toContain("00000000-0000-4000-8000-000000000000");
  }
});

test("food search reports missing credentials before opening or creating a database", () => {
  const { home, call } = fixture();
  const result = call("food", "search", "--query", "oats", "--json");

  expect(result.code).toBe(1);
  expect(result.stderr).toContain("USDA FoodData Central is not configured");
  expect(existsSync(join(home, "foot.sqlite"))).toBe(false);
});

test("single athlete onboarding needs no settings, provider, or messaging identity", () => {
  const { home, call } = fixture();
  expect(call("system", "doctor", "--json").code).toBe(1);
  expect(existsSync(join(home, "foot.sqlite"))).toBe(false);
  expect(call().code).not.toBe(0);
  success(call("system", "init", "--json"));
  success(call("athlete", "add", "--id", "alex", "--name", "Alex", "--timezone", "UTC", "--json"));
  success(call("athlete", "goal", "add", "--description", "Finish a 10K", "--json"));
  expect(success(call("athlete", "show", "--json"))).toMatchObject({ goals: [{ description: "Finish a 10K" }] });
  success(call("training", "add", "--type", "run", "--at", "2026-01-05T13:00:00Z", "--duration", "1700", "--distance", "5000", "--json"));
  expect(success(call("training", "week", "--week-of", "2026-01-07", "--json"))).toMatchObject({ runs: 1, knownDistanceMeters: 5000 });
  success(call("vitals", "add", "--metric", "fatigue", "--value", "0", "--unit", "score_0_10", "--json"));
  expect(success(call("vitals", "latest", "--metric", "fatigue", "--json"))).toMatchObject({ value: 0 });
  expect(success(call("system", "doctor", "--json"))).toMatchObject({ database: { status: "ready" }, integrations: { fdc: "not_configured" } });
  expect(existsSync(join(home, "settings.json"))).toBe(false);
  success(call("athlete", "add", "--id", "sam", "--name", "Sam", "--timezone", "UTC", "--json"));
  expect(call("athlete", "show", "--json").stderr).toContain("--athlete");
  expect(success(call("athlete", "show", "--athlete", "sam", "--json"))).toEqual({
    id: "sam", name: "Sam", timezone: "UTC", runningBackground: null, trainingPreferences: [],
    goals: [], personalRecords: [], targetRaces: [],
  });
  expect(call("athlete", "remove", "--athlete", "alex", "--json").code).not.toBe(0);
  expect(success(call("athlete", "show", "--athlete", "alex", "--json"))).toMatchObject({ id: "alex" });
});

test("athlete commands own personal details, background, preferences, goals, records, and races", () => {
  const { call } = fixture();
  success(call("system", "init", "--json"));
  success(call("athlete", "add", "--id", "alex", "--name", "Alex", "--timezone", "UTC", "--json"));
  expect(success(call("athlete", "show", "--json"))).toEqual({
    id: "alex", name: "Alex", timezone: "UTC", runningBackground: null, trainingPreferences: [],
    goals: [], personalRecords: [], targetRaces: [],
  });

  success(call("athlete", "edit", "--name", "Alex Runner", "--timezone", "America/Chicago", "--background", "Recreational runner", "--preferences", "Mornings; Trails", "--json"));
  expect(success(call("athlete", "show", "--json"))).toMatchObject({
    name: "Alex Runner", timezone: "America/Chicago", runningBackground: "Recreational runner", trainingPreferences: ["Mornings", "Trails"],
  });
  const empty = call("athlete", "edit", "--json");
  expect(empty.code).toBe(1);
  expect(empty.stderr).toContain("--name");

  success(call("athlete", "goal", "add", "--description", "Finish a 10K", "--target-date", "2026-05-10", "--json"));
  success(call("athlete", "record", "add", "--event", "10K", "--seconds", "3000", "--on", "2026-04-01", "--json"));
  success(call("athlete", "race", "add", "--name", "Spring Classic", "--event", "10K", "--date", "2026-05-10", "--goal-seconds", "2950", "--json"));
  expect(success(call("athlete", "goal", "list", "--json"))).toEqual([{ index: 1, description: "Finish a 10K", targetDate: "2026-05-10" }]);
  expect(success(call("athlete", "record", "list", "--json"))).toEqual([{ index: 1, event: "10K", durationSeconds: 3000, achievedOn: "2026-04-01" }]);
  expect(success(call("athlete", "race", "list", "--json"))).toEqual([{ index: 1, name: "Spring Classic", event: "10K", date: "2026-05-10", goalTimeSeconds: 2950 }]);

  for (const group of ["goal", "record", "race"]) success(call("athlete", group, "remove", "--index", "1", "--yes", "--json"));
  expect(success(call("athlete", "show", "--json"))).toMatchObject({ goals: [], personalRecords: [], targetRaces: [] });

  success(call("athlete", "edit", "--background", "", "--preferences", "", "--json"));
  expect(success(call("athlete", "show", "--json"))).toMatchObject({ runningBackground: null, trainingPreferences: [] });

  expect(call("profile", "show", "--json").code).toBe(1);
  expect(call("profile", "show", "--json").stderr).toContain("Unknown command: profile show");
  expect(success(call("athlete", "identity", "list", "--athlete", "alex", "--json"))).toEqual([]);
});

test("real PTY first run and cancellation", () => {
  const pty = fileURLToPath(new URL("./terminal-check.py", import.meta.url));
  const result = Bun.spawnSync(["python3", pty, process.execPath, "--no-env-file", entry], { timeout: 20000, stdout: "pipe", stderr: "pipe" });
  expect(result.stderr.toString(), result.stdout.toString()).toBe("");
  expect(result.exitCode).toBe(0);
  expect(result.stdout.toString()).toContain("PTY onboarding and cancellation passed");
}, 25000);

test("configures optional providers without logging secrets or contacting them", () => {
  const { home, call } = fixture({ FOOTON_FDC_API_KEY: "fixture-fdc-key", FOOTON_FINAL_SURGE_EMAIL: "fixture@example.test", FOOTON_FINAL_SURGE_PASSWORD: "fixture-password" });
  success(call("system", "init", "--json"));
  success(call("athlete", "add", "--id", "alex", "--name", "Alex", "--timezone", "UTC", "--json"));
  success(call("athlete", "add", "--id", "sam", "--name", "Sam", "--timezone", "UTC", "--json"));
  expect(call("integrations", "final-surge", "set", "--json").code).toBe(1);
  const fdc = call("integrations", "fdc", "set", "--json");
  const fs = call("integrations", "final-surge", "set", "--athlete", "alex", "--json");
  expect(success(fdc)).toEqual({ configured: true });
  expect(success(fs)).toEqual({ configured: true });
  const path = join(home, "settings.json");
  const saved = readFileSync(path, "utf8");
  expect(statSync(path).mode & 0o777).toBe(0o600);
  const alex = call("system", "doctor", "--athlete", "alex", "--json");
  expect(success(alex)).toMatchObject({ integrations: { fdc: "configured_not_checked", finalSurge: "configured_not_checked", tokenPresent: false } });
  expect(success(call("system", "doctor", "--athlete", "sam", "--json"))).toMatchObject({ integrations: { finalSurge: "not_configured" } });
  for (const secret of ["fixture-fdc-key", "fixture@example.test", "fixture-password"]) {
    expect(fdc.stdout + fs.stdout + alex.stdout).not.toContain(secret);
  }
  expect(readFileSync(path, "utf8")).toBe(saved);
  success(call("integrations", "final-surge", "clear", "--athlete", "alex", "--yes", "--json"));
  expect(success(call("system", "doctor", "--athlete", "alex", "--json"))).toMatchObject({ integrations: { finalSurge: "not_configured" } });
});

test("JSON output can be selected before the command", () => {
  const { call } = fixture();
  success(call("--json", "system", "init"));
  expect(success(call("--json", "athlete", "list"))).toEqual([]);
});

test("garmin backfill accepts --all or one complete explicit range", () => {
  const { call } = fixture();
  success(call("system", "init", "--json"));
  success(call("athlete", "add", "--id", "alex", "--name", "Alex", "--timezone", "UTC", "--json"));
  const missing = call("sync", "backfill", "--json");
  expect(missing.code).toBe(1);
  expect(missing.stderr).toContain("Provide --all or both --from and --to");
  const both = call("sync", "backfill", "--all", "--from", "2024-01-01", "--to", "2024-02-01", "--json");
  expect(both.code).toBe(1);
  expect(both.stderr).toContain("Choose --all or --from/--to");
  expect(call("sync", "backfill", "--all", "--json").stderr).toContain("No saved Garmin token");
  expect(call("sync", "backfill", "--help").stdout).toContain("--all");
});

test("historical training queries span any range with readable tables, details, and summaries", () => {
  const { call } = fixture();
  success(call("system", "init", "--json"));
  success(call("athlete", "add", "--id", "alex", "--name", "Alex", "--timezone", "UTC", "--json"));
  success(call("training", "add", "--type", "run", "--at", "2019-03-04T07:00:00Z", "--duration", "1800", "--moving", "1700", "--distance", "5000", "--name", "Old run", "--json"));
  success(call("training", "add", "--type", "run", "--at", "2026-01-05T13:00:00Z", "--duration", "3600", "--moving", "3500", "--distance", "10000", "--name", "New run", "--json"));
  success(call("vitals", "add", "--metric", "fatigue", "--value", "3", "--unit", "score_0_10", "--at", "2020-02-02T12:00:00Z", "--json"));

  const range = ["--from", "2019-01-01", "--to", "2026-12-31"];
  const records = success(call("training", "list", ...range, "--json")) as Record<string, unknown>[];
  expect(records).toHaveLength(2);
  expect(records[0]).toMatchObject({ name: "Old run", distanceMeters: 5000, movingDurationSeconds: 1700, localDate: "2019-03-04", source: "manual" });

  const table = call("training", "list", ...range).stdout;
  expect(table).toContain("Date");
  expect(table).toContain("Activity");
  expect(table).toContain("5.00 km");
  expect(table).toContain("28:20");
  expect(table).toContain("5:40 /km");
  expect(table).toContain("2 activities");

  const imperial = call("training", "list", ...range, "--units", "imperial").stdout;
  expect(imperial).toContain("3.11 mi");
  expect(imperial).toContain("/mi");

  const details = call("training", "list", ...range, "--limit", "1", "--details").stdout;
  expect(details).toContain("Details:");
  expect(details).toContain("Started at:");
  expect(details).toContain("Source key: Not recorded");
  expect(details).toContain("showing up to 1");

  expect(success(call("training", "list", ...range, "--limit", "1", "--json"))).toHaveLength(1);
  expect(success(call("training", "list", ...range, "--all", "--json"))).toHaveLength(2);
  expect(call("training", "list", ...range, "--all", "--limit", "5", "--json").code).toBe(1);

  const summary = success(call("training", "summary", ...range, "--json")) as Record<string, unknown>;
  expect(summary).toMatchObject({
    startDate: "2019-01-01", endDate: "2026-12-31", activities: 2, activeDays: 2,
    distanceMeters: 15000, movingSeconds: 5200, activitiesWithDistance: 2,
  });
  expect(summary.averagePaceSecondsPerKm).toBeCloseTo(5200 / 15, 6);
  const summaryText = call("training", "summary", ...range).stdout;
  expect(summaryText).toContain("15.00 km");
  expect(summaryText).toContain("2 activities on 2 active days");
  expect(summaryText).toContain("5:47 /km");
  expect(call("training", "summary", ...range, "--units", "imperial").stdout).toContain("9.32 mi");

  expect(success(call("vitals", "list", "--from", "2019-01-01", "--to", "2026-12-31", "--json"))).toHaveLength(1);
});

test("training detail renders stored Garmin laps, zones, and weather", () => {
  const { call, home } = fixture();
  success(call("system", "init", "--json"));
  success(call("athlete", "add", "--id", "alex", "--name", "Alex", "--timezone", "UTC", "--json"));
  success(call("training", "add", "--type", "run", "--at", "2026-11-20T07:00:00Z", "--duration", "1800", "--moving", "1750", "--distance", "5000", "--name", "Lap run", "--json"));
  const db = new Database(join(home, "foot.sqlite"));
  try {
    const id = (db.query("SELECT id FROM completed_activities LIMIT 1").get() as { id: string }).id;
    db.query("INSERT INTO activity_details (activity_id, laps_json, zones_json, weather_json, enriched_at) VALUES (?, ?, ?, ?, ?)").run(
      id,
      JSON.stringify([{ index: 1, distanceMeters: 5000, durationSeconds: 1750, movingDurationSeconds: 1750, averageHeartRateBpm: 150, maxHeartRateBpm: 170, elevationGainMeters: 30 }]),
      JSON.stringify({ heartRate: [{ zone: 1, seconds: 600 }], power: [] }),
      JSON.stringify({ temperatureC: 7.2, humidityPercent: 93, windSpeedKph: 21, windDirection: "n", condition: "Cloudy" }),
      "2026-11-20T12:00:00.000Z",
    );
  } finally { db.close(); }

  const detail = success(call("training", "detail", "--json")) as { activity: Record<string, unknown>; detail: Record<string, unknown> };
  expect(detail.activity).toMatchObject({ name: "Lap run", distanceMeters: 5000 });
  expect(detail.detail).toMatchObject({ laps: [{ index: 1, averageHeartRateBpm: 150 }], weather: { temperatureC: 7.2 } });

  const text = call("training", "detail").stdout;
  expect(text).toContain("Laps");
  expect(text).toContain("5.00 km");
  expect(text).toContain("5:50 /km");
  expect(text).toContain("HR zones: Z1 10:00");
  expect(text).toContain("7°C");
  expect(text).toContain("Cloudy");
  expect(call("training", "detail", "--units", "imperial").stdout).toContain("3.11 mi");

  const catalog = new Database(join(home, "foot.sqlite"));
  try { catalog.query("DELETE FROM activity_details").run(); } finally { catalog.close(); }
  expect(call("training", "detail").stdout).toContain("No Garmin detail stored");
});

test("garmin enrichment and metrics validate flags before provider access", () => {
  const { call } = fixture();
  success(call("system", "init", "--json"));
  success(call("athlete", "add", "--id", "alex", "--name", "Alex", "--timezone", "UTC", "--json"));
  const partial = call("sync", "enrich", "--from", "2026-01-01", "--json");
  expect(partial.code).toBe(1);
  expect(partial.stderr).toContain("Provide both --from and --to");
  expect(call("sync", "enrich", "--json").stderr).toContain("No saved Garmin token");
  expect(call("sync", "metrics", "--json").stderr).toContain("No saved Garmin token");
});

test("a failed athlete deletion preserves both providers' credentials", () => {
  const { home, call } = fixture({ FOOTON_FINAL_SURGE_EMAIL: "fixture@example.test", FOOTON_FINAL_SURGE_PASSWORD: "fixture-password" });
  success(call("system", "init", "--json"));
  const add = ["athlete", "add", "--id", "alex", "--name", "Alex", "--timezone", "UTC", "--json"];
  success(call(...add));
  success(call("integrations", "final-surge", "set", "--json"));
  const settings = join(home, "settings.json");
  const before = readFileSync(settings, "utf8");
  const tokenDir = join(home, "garmin", "alex");
  mkdirSync(tokenDir, { recursive: true, mode: 0o700 });
  const tokenPath = join(tokenDir, "garmin_tokens.json");
  writeFileSync(tokenPath, "synthetic-token-file", { mode: 0o600 });
  const db = new Database(join(home, "foot.sqlite"));
  try {
    db.exec("CREATE TRIGGER restrict_removal BEFORE DELETE ON users BEGIN SELECT RAISE(ABORT, 'fixture blocks deletion'); END");
    expect(call("athlete", "remove", "--yes", "--json").code).toBe(1);
    expect(readFileSync(settings, "utf8")).toBe(before);
    expect(readFileSync(tokenPath, "utf8")).toBe("synthetic-token-file");
    db.exec("DROP TRIGGER restrict_removal");
  } finally { db.close(); }
  success(call("athlete", "remove", "--yes", "--json"));
  expect(existsSync(tokenPath)).toBe(false);
  expect(readFileSync(settings, "utf8")).not.toContain("fixture-password");
  success(call(...add));
});

test("athlete removal refuses to race an active Garmin operation", () => {
  const { home, call } = fixture();
  success(call("system", "init", "--json"));
  success(call("athlete", "add", "--id", "alex", "--name", "Alex", "--timezone", "UTC", "--json"));
  const storage = openStorage(join(home, "foot.sqlite")), owner = `${process.pid}:test-removal`;
  expect(claimGarmin(storage.db, "alex", owner)).toBeDefined();
  storage.close();
  const removal = call("athlete", "remove", "--yes", "--json");
  expect(removal.code).toBe(1);
  expect(removal.stderr).toContain("Another Footon Garmin command is running");
  expect(success(call("athlete", "show", "--json"))).toMatchObject({ id: "alex" });
  const verification = openStorage(join(home, "foot.sqlite"));
  expect(releaseGarmin(verification.db, "alex", owner)).toBe(true);
  verification.close();
});

test("help lists immediate children and only applicable command flags", () => {
  const { call } = fixture({ COLUMNS: "48", NO_COLOR: "" });
  const root = call("--help");
  expect(root.code).toBe(0);
  for (const term of ["Usage", "Commands", "athlete", "training", "Examples"]) expect(root.stdout).toContain(term);
  expect(root.stdout).not.toContain("garmin backfill");
  expect(root.stdout).not.toContain("\x1b");
  expect(Math.max(...root.stdout.split("\n").map(line => Bun.stringWidth(line)))).toBeLessThanOrEqual(48);
  expect(call("athlete", "--help").stdout).toContain("goal");
  expect(call("athlete", "--help").stdout).toContain("record");
  expect(call("athlete", "--help").stdout).not.toContain("--description");
  expect(call("athlete", "goal", "--help").stdout).toContain("remove");
  expect(call("profile", "--help").code).toBe(1);
  const leaf = call("athlete", "goal", "add", "--help").stdout;
  expect(leaf).toContain("--description");
  expect(leaf).toContain("--athlete ID");
  expect(leaf).toContain("Examples");
  expect(call("athlete", "edit", "--help").stdout).toContain("--background");
  expect(call("food", "search", "--help").stdout).not.toContain("--athlete");
  expect(call("athlete", "use", "--help").stdout).toContain("[ID]");
  expect(call("integrations", "fdc", "check", "--athlete", "alex").code).toBe(1);
  expect(call("food", "search", "--athlete", "alex", "--help").code).toBe(1);
  expect(call("system", "init", "--athlete", "alex").code).toBe(1);
  expect(call("athlete", "use", "--athlete", "alex").code).toBe(1);
  for (const scope of [[], ["athlete"], ["athlete", "show"]]) {
    const invalid = call("--json", ...scope, "--help");
    expect(invalid.code).toBe(1);
    expect(JSON.parse(invalid.stdout)).toEqual({ success: false, error: "--json is for command results; omit it for help" });
  }
});

test("CLI athlete preference persists, overrides do not write it, and clearing leaves records and settings", () => {
  const { call, home } = fixture({ FOOTON_FDC_API_KEY: "fixture-key" });
  success(call("system", "init", "--json"));
  for (const id of ["alex", "sam"]) success(call("athlete", "add", "--id", id, "--name", id === "alex" ? "Alex Runner" : "Sam Runner", "--timezone", "UTC", "--json"));
  expect(call("athlete", "use", "--json").code).toBe(1);
  expect(success(call("athlete", "use", "alex", "--json"))).toMatchObject({ active: { id: "alex" } });
  expect(success(call("athlete", "show", "--json"))).toMatchObject({ id: "alex" });
  expect(call("athlete", "show").stdout).toContain("Active athlete: Alex Runner (alex)");
  expect(success(call("athlete", "show", "--athlete", "sam", "--json"))).toMatchObject({ id: "sam" });
  expect(call("athlete", "show", "--athlete", "sam").stdout).toContain("Athlete override: Sam Runner (sam)");
  expect(success(call("athlete", "current", "--json"))).toMatchObject({ active: { id: "alex" } });
  expect(call("athlete", "use", "missing", "--json").code).toBe(1);
  success(call("integrations", "fdc", "set", "--json"));
  const before = readFileSync(join(home, "settings.json"), "utf8");
  expect(success(call("athlete", "clear", "--json"))).toMatchObject({ active: null });
  expect(success(call("athlete", "list", "--json"))).toHaveLength(2);
  expect(call("athlete", "show", "--json").stderr).toContain("athlete use");
  expect(readFileSync(join(home, "settings.json"), "utf8")).toBe(before);
  success(call("athlete", "use", "alex", "--json"));
  const db = new Database(join(home, "foot.sqlite"));
  try { db.exec("DELETE FROM users WHERE id='alex'"); } finally { db.close(); }
  expect(success(call("athlete", "current", "--json"))).toEqual({ active: null, staleId: "alex" });
  expect(success(call("athlete", "show", "--json"))).toMatchObject({ id: "sam" });
  expect(call("athlete", "show").stdout).toContain("Saved athlete alex no longer exists");
  success(call("athlete", "use", "sam", "--json"));
  success(call("athlete", "remove", "--yes", "--json"));
  expect(success(call("athlete", "current", "--json"))).toEqual({ active: null });
});


test("an alternate database does not inherit the active athlete for the same FOOTON_HOME", () => {
  const env: Record<string, string> = {};
  const { call, home } = fixture(env);
  const add = (id: string) => success(call("athlete", "add", "--id", id, "--name", id, "--timezone", "UTC", "--json"));
  success(call("system", "init", "--json")); add("alex");
  success(call("athlete", "use", "alex", "--json"));
  env.FOOTON_DB_PATH = join(home, "alternate.sqlite");
  success(call("system", "init", "--json")); add("alex"); add("sam");
  expect(success(call("athlete", "current", "--json"))).toEqual({ active: null });
  success(call("athlete", "use", "sam", "--json"));
  expect(success(call("athlete", "show", "--json"))).toMatchObject({ id: "sam" });
  delete env.FOOTON_DB_PATH;
  expect(success(call("athlete", "show", "--json"))).toMatchObject({ id: "alex" });
});


test("Garmin auth reports a sanitized exchange failure and preserves the athlete's saved session", () => {
  const { home, call } = fixture({ GARMIN_EMAIL: "fixture@example.test", GARMIN_PASSWORD: "fixture-password" });
  success(call("system", "init", "--json"));
  for (const id of ["emily", "other"]) success(call("athlete", "add", "--id", id, "--name", id, "--timezone", "UTC", "--json"));
  const tokens = { access_token: "original-access", refresh_token: "original-refresh", client_id: "fixture", expires_at: 2147483647 };
  for (const id of ["emily", "other"]) {
    const directory = join(home, "garmin", id);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    writeFileSync(join(directory, "garmin_tokens.json"), JSON.stringify(tokens), { mode: 0o600 });
  }
  const preload = join(home, "mock-auth.ts");
  writeFileSync(preload, `globalThis.fetch = async (input) => {
    const path = new URL(String(input)).pathname;
    if (path.endsWith("/sign-in")) return new Response("sign-in", { headers: { "set-cookie": "SSO=private-cookie; Path=/" } });
    if (path.endsWith("/login")) return Response.json({ responseStatus: { type: "SUCCESSFUL" }, serviceTicketId: "private-ticket" });
    if (path.endsWith("/oauth/token")) return Response.json({ error: "invalid_grant", error_description: "private-body" }, { status: 401 });
    throw new Error("Unexpected fixture request");
  };`);
  const args = [process.execPath, "--no-env-file", "--preload", preload, entry, "integrations", "garmin", "auth", "--athlete", "emily", "--replace"];
  for (const json of [false, true]) {
    const result = Bun.spawnSync(json ? [...args, "--json"] : args, {
      env: { ...process.env, FOOTON_HOME: home, FOOTON_DB_PATH: undefined, GARMIN_EMAIL: "fixture@example.test", GARMIN_PASSWORD: "fixture-password" },
      stdin: "ignore", stdout: "pipe", stderr: "pipe",
    });
    expect(result.exitCode).toBe(1);
    const stderr = result.stderr.toString();
    expect(stderr).toMatch(/token exchange.*HTTP 401.*invalid_grant/i);
    expect(stderr + result.stdout.toString()).not.toMatch(/private-|fixture-password|fixture@example|original-(access|refresh)/);
    if (json) expect(JSON.parse(result.stdout.toString()) as unknown).toMatchObject({ success: false, authentication: { stage: "token-exchange", httpStatus: 401, providerStatus: "invalid_grant" } });
    else expect(result.stdout.toString()).toBe("");
  }
  for (const id of ["emily", "other"]) expect(readFileSync(join(home, "garmin", id, "garmin_tokens.json"), "utf8")).toBe(JSON.stringify(tokens));
});


test("Garmin Personal API is explicit and cannot use or fall back to SSO sync", () => {
  const { call } = fixture({ GARMIN_EMAIL: "not-used@example.test", GARMIN_PASSWORD: "not-used" });
  success(call("system", "init", "--json"));
  success(call("athlete", "add", "--id", "alex", "--name", "Alex", "--timezone", "UTC", "--json"));
  const auth = call("integrations", "garmin", "auth", "--method", "personal", "--json");
  expect(auth.code).toBe(1);
  expect(auth.stderr).toContain("hidden terminal prompt");
  expect(auth.stderr).toContain("connect.garmin.com/app/settings/personalApiToken");
  for (const args of [["sync", "import"], ["sync", "backfill", "--all"], ["sync", "enrich"], ["sync", "metrics"]]) {
    const result = call(...args, "--method", "personal", "--json");
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("Personal supports authentication and probe only");
  }
  expect(call("integrations", "garmin", "bind", "--method", "personal", "--json").stderr).toContain("Unknown option");
  expect(call("integrations", "garmin", "probe", "--from", "2026-01-01", "--to", "2026-01-02", "--json").stderr).toContain("No saved Garmin Personal API key");
});

test("USDA food edits stay offline and optional while lookups require configured credentials", () => {
  const { home, call } = fixture();
  success(call("system", "init", "--json"));
  success(call("athlete", "add", "--id", "alex", "--name", "Alex", "--timezone", "UTC", "--json"));
  const entryId = crypto.randomUUID();
  const db = new Database(join(home, "foot.sqlite"));
  try {
    db.query("INSERT INTO food_logs VALUES (?,?,?,?,?,?,?)").run(entryId, "alex", 9, "Apple", 100, "2026-10-20T15:00:00.000Z",
      JSON.stringify({ caloriesKcal: 100, proteinG: 5, carbohydratesG: 20, fatG: 1, fiberG: 3, sodiumMg: 0 }));
  } finally { db.close(); }

  expect(success(call("food", "edit", "--entry", entryId, "--grams", "150", "--json"))).toMatchObject({ success: true, entry: { quantityG: 150 } });
  const offlineReplacement = call("food", "edit", "--entry", entryId, "--grams", "120", "--fdc-id", "10", "--json");
  expect(offlineReplacement.code).toBe(1);
  expect(JSON.parse(offlineReplacement.stdout)).toMatchObject({ success: false, error: { code: "food_lookup_failed" } });

  const log = call("food", "log", "--fdc-id", "9", "--grams", "100", "--json");
  expect(log.code).toBe(1);
  expect(log.stderr).toContain("USDA FoodData Central is not configured");
  expect(call("food", "search", "--query", "oats", "--json").stderr).toContain("USDA FoodData Central is not configured");
});

test("sync configure persists explicit per-athlete policy and status is offline", () => {
  const { home, call } = fixture();
  success(call("system", "init", "--json"));
  success(call("athlete", "add", "--id", "alex", "--name", "Alex", "--timezone", "UTC", "--json"));

  const empty = call("sync", "schedule", "--athlete", "alex", "--json");
  expect(empty.code).toBe(1);
  expect(empty.stderr).toContain("Specify a cadence or a history range");

  expect(success(call("sync", "schedule", "--athlete", "alex", "--incremental-minutes", "15", "--enrichment-minutes", "0", "--metrics-minutes", "30", "--json")))
    .toMatchObject({ athleteId: "alex", enabled: ["incremental", "metrics"], historyQueued: false });
  const status = success(call("sync", "status", "--athlete", "alex", "--json")) as { offline: boolean; athletes: { athlete: { id: string }; schedule: { kind: string; enabled: boolean; cadenceSeconds: number | null }[] }[] };
  expect(status.offline).toBe(true);
  expect(status.athletes).toHaveLength(1);
  expect(status.athletes[0].schedule).toEqual(expect.arrayContaining([
    expect.objectContaining({ kind: "incremental", enabled: true, cadenceSeconds: 900 }),
    expect.objectContaining({ kind: "enrichment", enabled: false, cadenceSeconds: null }),
    expect.objectContaining({ kind: "metrics", enabled: true, cadenceSeconds: 1800 }),
  ]));
  expect(existsSync(join(home, "garmin", "alex", "garmin_tokens.json"))).toBe(false);
});

test("sync status human output summarizes operations, schedules, coverage, and backlog", () => {
  const { call } = fixture();
  success(call("system", "init", "--json"));
  success(call("athlete", "add", "--id", "alex", "--name", "Alex", "--timezone", "UTC", "--json"));
  success(call("sync", "schedule", "--athlete", "alex", "--incremental-minutes", "60", "--json"));

  const result = call("sync", "status", "--athlete", "alex");
  expect(result.code).toBe(0);
  expect(result.stdout).toContain("SSO capabilities:");
  expect(result.stdout).not.toContain("due (due)");
  expect(result.stdout).toContain("Coverage:");
  expect(result.stdout).toContain("Backlog:");
  const coverage = result.stdout.slice(result.stdout.indexOf("Coverage:"), result.stdout.indexOf("Backlog:"));
  expect(coverage).not.toContain("uncovered dataset-days");
  expect(result.stdout.length).toBeLessThan(2_000);
});


test("run-due reports failed jobs as command failures but allows deliberate deferrals", () => {
  expect(failure({ jobs: [{ status: "failed" }] })).toBe(true);
  expect(failure({ jobs: [{ status: "deferred" }] })).toBe(false);
});

test("sync status human output avoids repeated due and backlog labels", () => {
  const command = commands.find(item => item.name === "sync status")!;
  const body = resultBody(command, {
    athletes: [{
      athlete: { id: "alex", name: "Alex", timezone: "UTC" },
      operations: [{ method: "sso", operation: "history", supported: true, state: "due", due: true, blockedReason: null }],
      claim: null,
      schedule: [],
      enrichment: { status: "never", backlog: 0, deferredUntil: null, hasError: false },
      coverage: { range: { startDate: "2026-01-01", endDate: "2026-01-07" }, datasets: {} },
      backlog: { uncoveredDatasetDays: 4, enrichment: 0 },
    }],
  }, 120);
  const coverage = body.slice(body.indexOf("Coverage:"), body.indexOf("Backlog:"));
  expect(body).toContain("history: due");
  expect(body).not.toContain("due (due)");
  expect(coverage).not.toContain("uncovered dataset-days");
  expect(body).toContain("Backlog: 4 uncovered dataset-days");
});

test("sync status diagnoses a held claim and explicit recovery refuses the live owner", () => {
  const { home, call } = fixture();
  success(call("system", "init", "--json"));
  success(call("athlete", "add", "--id", "alex", "--name", "Alex", "--timezone", "UTC", "--json"));
  const db = new Database(join(home, "foot.sqlite"));
  try {
    db.query("INSERT INTO sync_claims (user_id, provider, owner, pid, acquired_at) VALUES ('alex','garmin','test-owner',?,?)")
      .run(process.pid, new Date().toISOString());
  } finally { db.close(); }

  const status = success(call("sync", "status", "--athlete", "alex", "--json")) as { athletes: { claim: { pid: number; pidStatus: string } | null }[] };
  expect(status.athletes[0].claim).toMatchObject({ pid: process.pid, pidStatus: "present_or_unverifiable" });
  expect(call("sync", "recover-claim", "--athlete", "alex", "--json").stderr).toContain("live or unverifiable");
  const verify = new Database(join(home, "foot.sqlite"));
  try { expect(verify.query("SELECT owner FROM sync_claims WHERE user_id = 'alex'").get()).toEqual({ owner: "test-owner" }); }
  finally { verify.close(); }
});

test("run-due is application-wide and harmless when no work is scheduled", () => {
  const { call } = fixture();
  success(call("system", "init", "--json"));
  success(call("athlete", "add", "--id", "alex", "--name", "Alex", "--timezone", "UTC", "--json"));
  expect(success(call("sync", "run-due", "--json"))).toMatchObject({
    considered: 0, jobs: [], stoppedBy: null,
  });
});


test("intent-based command groups expose only their immediate children and retire old paths", () => {
  const { call } = fixture();
  const root = call("--help");
  for (const group of ["athlete", "training", "food", "vitals", "integrations", "sync", "system"]) expect(root.stdout).toMatch(new RegExp(`^  ${group}\\s`, "m"));
  for (const obsolete of [["init"], ["db", "status"], ["doctor"], ["identity", "list"], ["provider", "fdc", "set"], ["garmin", "sync"], ["sync", "configure"]]) {
    const result = call(...obsolete, "--help");
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("Unknown command");
  }
  const integrations = call("integrations", "--help");
  expect(integrations.stdout).toContain("garmin");
  expect(integrations.stdout).not.toContain("backfill");
  const sync = call("sync", "--help");
  expect(sync.stdout).toContain("backfill");
  expect(sync.stdout).not.toContain("--days");
  expect(call("sync", "import", "--help").stdout).toContain("--days");
  expect(call("sync", "run-due", "--athlete", "alex", "--json").stderr).toContain("Unknown option");
  expect(call("system", "doctor", "--help").stdout).toContain("--athlete ID");
  const capabilities = call("integrations", "garmin", "capabilities", "--help");
  expect(capabilities.code).toBe(0);
  expect(capabilities.stdout).toContain("--athlete ID");
});


test("system init does not migrate an existing database and system doctor remains read-only", () => {
  const { call, home } = fixture();
  expect(call("system", "migrate", "--json").code).toBe(1);
  expect(existsSync(join(home, "foot.sqlite"))).toBe(false);
  new Database(join(home, "foot.sqlite")).close();
  expect(call("system", "init", "--json").stderr).toContain("footon system migrate");
  const doctor = call("system", "doctor", "--json");
  expect(doctor.code).toBe(1);
  expect(JSON.parse(doctor.stdout)).toMatchObject({ database: { status: "migrations_pending", applied: 0 } });
  expect(success(call("system", "migrate", "--json"))).toMatchObject({ status: "ready", ok: true });
  expect(success(call("system", "init", "--json"))).toMatchObject({ status: "ready" });
  success(call("athlete", "add", "--id", "alex", "--name", "Alex", "--timezone", "UTC", "--json"));
  const human = call("system", "doctor", "--athlete", "alex");
  expect(human.code).toBe(0);
  expect(human.stdout).toContain("Athlete override: Alex (alex)");
  expect(human.stdout).toContain("Database: ready");
  expect(human.stdout).toContain("No provider was contacted");
});

test("training intelligence CLI operations use stored data and keep athlete scope", () => {
  const { home, call } = fixture();
  success(call("system", "init", "--json"));
  for (const [id, name] of [["alex", "Alex"], ["sam", "Sam"]]) {
    success(call("athlete", "add", "--id", id, "--name", name, "--timezone", "UTC", "--json"));
  }
  const earlier = new Date(Date.now() - 2 * 86_400_000).toISOString().slice(0, 10);
  const later = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
  for (const [athlete, at, duration, distance] of [
    ["alex", `${earlier}T07:00:00Z`, "1800", "5000"],
    ["alex", `${later}T07:00:00Z`, "1900", "5000"],
    ["sam", `${earlier}T07:00:00Z`, "900", "2500"],
  ]) success(call("training", "add", "--athlete", athlete, "--type", "run", "--at", at, "--duration", duration, "--moving", duration, "--distance", distance, "--json"));
  const db = new Database(join(home, "foot.sqlite"));
  let alexIds: string[];
  let beforeRows: { count: number };
  try {
    alexIds = (db.query("SELECT id FROM completed_activities WHERE user_id='alex' ORDER BY local_date, id").all() as { id: string }[]).map(row => row.id);
    beforeRows = db.query("SELECT count(*) AS count FROM completed_activities").get() as { count: number };
  }
  finally { db.close(); }

  const trends = success(call("training", "trends", "--from", earlier, "--to", later, "--bucket", "month", "--athlete", "alex", "--json")) as { schemaVersion: number; range: { startDate: string; endDate: string; bucket: string }; buckets: { runs: number; distanceMeters: number | null; movingSeconds: number | null }[] };
  expect(trends).toMatchObject({ schemaVersion: 1, range: { startDate: earlier, endDate: later, bucket: "month" } });
  expect(trends.buckets.reduce((total, bucket) => total + bucket.runs, 0)).toBe(2);
  expect(trends.buckets.reduce((total, bucket) => total + (bucket.distanceMeters ?? 0), 0)).toBe(10000);
  const movingSeconds = trends.buckets.reduce((total, bucket) => total + (bucket.movingSeconds ?? 0), 0);
  expect(1000 * movingSeconds / 10000).toBe(370);
  const today = new Date().toISOString().slice(0, 10);
  expect(call("training", "trends", "--from", today, "--to", today, "--athlete", "alex").stdout).toContain("incomplete");

  const analysis = success(call("training", "analyze", "--id", alexIds[1], "--athlete", "alex", "--json")) as { status: string; activity: { id: string }; structure: { label: string; reason: string } };
  expect(analysis).toMatchObject({ status: "available", activity: { id: alexIds[1] }, structure: { label: "unknown", reason: "missing_laps" } });
  expect(analysis).not.toHaveProperty("userId");
  expect(call("training", "analyze", "--id", "invalid-id", "--athlete", "alex", "--json")).toMatchObject({ code: 1, stderr: expect.stringContaining("--id must be a UUID") });
  expect(success(call("training", "analyze", "--athlete", "alex", "--json"))).toMatchObject({ activity: { id: alexIds[1] } });
  const missingId = crypto.randomUUID();
  expect(success(call("training", "analyze", "--id", missingId, "--athlete", "alex", "--json"))).toBeNull();
  expect(success(call("training", "similar", "--id", missingId, "--athlete", "alex", "--json"))).toBeNull();
  expect(success(call("training", "compare", "--id", missingId, "--against", alexIds[0], "--athlete", "alex", "--json"))).toBeNull();
  const similar = success(call("training", "similar", "--id", alexIds[1], "--athlete", "alex", "--json")) as { status: string; candidateCount: number; matches: { activity: { id: string } }[] };
  expect(similar).toMatchObject({ status: "available", candidateCount: 1, matches: [{ activity: { id: alexIds[0] } }] });
  const comparison = success(call("training", "compare", "--id", alexIds[1], "--against", alexIds[0], "--athlete", "alex", "--json")) as { target: { id: string }; reference: { id: string }; comparison: { differences: { distanceMeters: number | null } } };
  expect(comparison).toMatchObject({ target: { id: alexIds[1] }, reference: { id: alexIds[0] }, comparison: { differences: { distanceMeters: 0 } } });
  expect(success(call("training", "analyze", "--id", alexIds[1], "--athlete", "sam", "--json"))).toBeNull();
  expect(success(call("training", "similar", "--id", alexIds[1], "--athlete", "sam", "--json"))).toBeNull();
  expect(success(call("training", "compare", "--id", alexIds[1], "--against", alexIds[0], "--athlete", "sam", "--json"))).toBeNull();
  expect(call("training", "trends", "--from", "2026-11-01", "--athlete", "alex", "--json").stderr).toContain("Provide both --from and --to");
  expect(call("training", "similar", "--id", "not-a-uuid", "--athlete", "alex", "--json").stderr).toContain("UUID");
  expect(call("training", "trends", "--help").stdout).toContain("--bucket");
  expect(call("training", "analyze", "--help").stdout).toContain("--id");
  for (const command of ["trends", "analyze", "similar", "compare"]) {
    expect(call("training", command, "--help").stdout).toContain("Scope: athlete");
  }
  expect(call("training", "analyze", "--id", alexIds[1], "--athlete", "alex").stdout).toContain("Structure:");
  expect(call("training", "compare", "--id", alexIds[1], "--against", alexIds[0], "--athlete", "alex").stdout).toContain("Differences (target − reference)");
  expect(call("training", "trends", "--from", earlier, "--to", later, "--bucket", "week", "--athlete", "alex").stdout).toContain("Runs");
  const verify = new Database(join(home, "foot.sqlite"));
  try { expect(verify.query("SELECT count(*) AS count FROM completed_activities").get()).toEqual(beforeRows); }
  finally { verify.close(); }
  expect(existsSync(join(home, "settings.json"))).toBe(false);
});
