import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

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
  expect(result.code).toBe(0);
  return JSON.parse(result.stdout) as unknown;
}

test("single athlete onboarding needs no settings, provider, or messaging identity", () => {
  const { home, call } = fixture();
  expect(call("doctor", "--json").code).toBe(1);
  expect(existsSync(join(home, "foot.sqlite"))).toBe(false);
  expect(call().code).not.toBe(0);
  success(call("init", "--json"));
  success(call("athlete", "add", "--id", "alex", "--name", "Alex", "--timezone", "UTC", "--json"));
  success(call("profile", "goal", "add", "--description", "Finish a 10K", "--json"));
  expect(success(call("profile", "show", "--json"))).toMatchObject({ goals: [{ description: "Finish a 10K" }] });
  success(call("training", "add", "--type", "run", "--at", "2026-01-05T13:00:00Z", "--duration", "1700", "--distance", "5000", "--json"));
  expect(success(call("training", "week", "--week-of", "2026-01-07", "--json"))).toMatchObject({ runs: 1, knownDistanceMeters: 5000 });
  success(call("vitals", "add", "--metric", "fatigue", "--value", "0", "--unit", "score_0_10", "--json"));
  expect(success(call("vitals", "latest", "--metric", "fatigue", "--json"))).toMatchObject({ value: 0 });
  expect(success(call("doctor", "--json"))).toMatchObject({ database: { status: "ready" }, integrations: { fdc: "not_configured" } });
  expect(existsSync(join(home, "settings.json"))).toBe(false);
  success(call("athlete", "add", "--id", "sam", "--name", "Sam", "--timezone", "UTC", "--json"));
  expect(call("profile", "show", "--json").stderr).toContain("--athlete");
  expect(success(call("profile", "show", "--athlete", "sam", "--json"))).toBeNull();
  expect(call("athlete", "remove", "--athlete", "alex", "--json").code).not.toBe(0);
  expect(success(call("athlete", "show", "--athlete", "alex", "--json"))).toMatchObject({ id: "alex" });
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
  success(call("init", "--json"));
  success(call("athlete", "add", "--id", "alex", "--name", "Alex", "--timezone", "UTC", "--json"));
  success(call("athlete", "add", "--id", "sam", "--name", "Sam", "--timezone", "UTC", "--json"));
  expect(call("provider", "final-surge", "set", "--json").code).toBe(1);
  const fdc = call("provider", "fdc", "set", "--json");
  const fs = call("provider", "final-surge", "set", "--athlete", "alex", "--json");
  expect(success(fdc)).toEqual({ configured: true });
  expect(success(fs)).toEqual({ configured: true });
  const path = join(home, "settings.json");
  const saved = readFileSync(path, "utf8");
  expect(statSync(path).mode & 0o777).toBe(0o600);
  const alex = call("doctor", "--athlete", "alex", "--json");
  expect(success(alex)).toMatchObject({ integrations: { fdc: "configured_not_checked", finalSurge: "configured_not_checked", tokenPresent: false } });
  expect(success(call("doctor", "--athlete", "sam", "--json"))).toMatchObject({ integrations: { finalSurge: "not_configured" } });
  for (const secret of ["fixture-fdc-key", "fixture@example.test", "fixture-password"]) {
    expect(fdc.stdout + fs.stdout + alex.stdout).not.toContain(secret);
  }
  expect(readFileSync(path, "utf8")).toBe(saved);
  success(call("provider", "final-surge", "clear", "--athlete", "alex", "--yes", "--json"));
  expect(success(call("doctor", "--athlete", "alex", "--json"))).toMatchObject({ integrations: { finalSurge: "not_configured" } });
});

test("JSON output can be selected before the command", () => {
  const { call } = fixture();
  success(call("--json", "init"));
  expect(success(call("--json", "athlete", "list"))).toEqual([]);
});

test("a failed athlete deletion preserves both providers' credentials", () => {
  const { home, call } = fixture({ FOOTON_FINAL_SURGE_EMAIL: "fixture@example.test", FOOTON_FINAL_SURGE_PASSWORD: "fixture-password" });
  success(call("init", "--json"));
  const add = ["athlete", "add", "--id", "alex", "--name", "Alex", "--timezone", "UTC", "--json"];
  success(call(...add));
  success(call("provider", "final-surge", "set", "--json"));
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


test("help lists immediate children and only applicable command flags", () => {
  const { call } = fixture({ COLUMNS: "48", NO_COLOR: "" });
  const root = call("--help");
  expect(root.code).toBe(0);
  for (const term of ["Usage", "Commands", "athlete", "training", "Examples"]) expect(root.stdout).toContain(term);
  expect(root.stdout).not.toContain("garmin backfill");
  expect(root.stdout).not.toContain("\x1b");
  expect(Math.max(...root.stdout.split("\n").map(line => Bun.stringWidth(line)))).toBeLessThanOrEqual(48);
  expect(call("profile", "--help").stdout).toContain("goal");
  expect(call("profile", "--help").stdout).not.toContain("--description");
  expect(call("profile", "goal", "--help").stdout).toContain("remove");
  const leaf = call("profile", "goal", "add", "--help").stdout;
  expect(leaf).toContain("--description");
  expect(leaf).toContain("--athlete ID");
  expect(leaf).toContain("Examples");
  expect(call("food", "search", "--help").stdout).not.toContain("--athlete");
  expect(call("athlete", "use", "--help").stdout).toContain("[ID]");
  expect(call("doctor", "--live", "fdc", "--athlete", "alex").code).toBe(1);
  expect(call("food", "search", "--athlete", "alex", "--help").code).toBe(1);
  expect(call("init", "--athlete", "alex").code).toBe(1);
  expect(call("athlete", "use", "--athlete", "alex").code).toBe(1);
  for (const scope of [[], ["profile"], ["athlete", "show"]]) {
    const invalid = call("--json", ...scope, "--help");
    expect(invalid.code).toBe(1);
    expect(JSON.parse(invalid.stdout)).toEqual({ success: false, error: "--json is for command results; omit it for help" });
  }
});

test("CLI athlete preference persists, overrides do not write it, and clearing leaves records and settings", () => {
  const { call, home } = fixture({ FOOTON_FDC_API_KEY: "fixture-key" });
  success(call("init", "--json"));
  for (const id of ["alex", "sam"]) success(call("athlete", "add", "--id", id, "--name", id === "alex" ? "Alex Runner" : "Sam Runner", "--timezone", "UTC", "--json"));
  expect(call("athlete", "use", "--json").code).toBe(1);
  expect(success(call("athlete", "use", "alex", "--json"))).toMatchObject({ active: { id: "alex" } });
  expect(success(call("athlete", "show", "--json"))).toMatchObject({ id: "alex" });
  expect(call("profile", "show").stdout).toContain("Active athlete: Alex Runner (alex)");
  expect(success(call("athlete", "show", "--athlete", "sam", "--json"))).toMatchObject({ id: "sam" });
  expect(call("profile", "show", "--athlete", "sam").stdout).toContain("Athlete override: Sam Runner (sam)");
  expect(success(call("athlete", "current", "--json"))).toMatchObject({ active: { id: "alex" } });
  expect(call("athlete", "use", "missing", "--json").code).toBe(1);
  success(call("provider", "fdc", "set", "--json"));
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
  expect(call("profile", "show").stdout).toContain("Saved athlete alex no longer exists");
  success(call("athlete", "use", "sam", "--json"));
  success(call("athlete", "remove", "--yes", "--json"));
  expect(success(call("athlete", "current", "--json"))).toEqual({ active: null });
});


test("an alternate database does not inherit the active athlete for the same FOOTON_HOME", () => {
  const env: Record<string, string> = {};
  const { call, home } = fixture(env);
  const add = (id: string) => success(call("athlete", "add", "--id", id, "--name", id, "--timezone", "UTC", "--json"));
  success(call("init", "--json")); add("alex");
  success(call("athlete", "use", "alex", "--json"));
  env.FOOTON_DB_PATH = join(home, "alternate.sqlite");
  success(call("init", "--json")); add("alex"); add("sam");
  expect(success(call("athlete", "current", "--json"))).toEqual({ active: null });
  success(call("athlete", "use", "sam", "--json"));
  expect(success(call("athlete", "show", "--json"))).toMatchObject({ id: "sam" });
  delete env.FOOTON_DB_PATH;
  expect(success(call("athlete", "show", "--json"))).toMatchObject({ id: "alex" });
});
