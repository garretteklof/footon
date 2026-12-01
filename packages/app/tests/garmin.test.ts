import { afterAll, afterEach, expect, mock, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { addAthlete, claimGarmin, garminTokenPath, migrateDatabase, openStorage, releaseGarmin, type StorageConnection } from "@footon/storage";

type TokenSet = { expires_at?: number };
let fileTokens: TokenSet | undefined = {};
const loginResult = { status: "success" };
let loginError: Error | undefined;
const savedSaves: unknown[] = [];
let client: Record<string, unknown>;

class FakeStore {
  private tokens: TokenSet | undefined;
  constructor(private readonly path?: string) {}
  async load() { return this.path ? fileTokens : this.tokens; }
  async save(tokens: TokenSet) { savedSaves.push(tokens); if (this.path) fileTokens = tokens; else this.tokens = tokens; }
  seed(tokens: TokenSet) { this.tokens = tokens; }
  async clear() { if (this.path) fileTokens = undefined; }
}

class FakeGarmin {
  readonly profile: unknown;
  readonly activities: unknown;
  readonly wellness: unknown;
  readonly weight: unknown;
  readonly training: unknown;
  private readonly store: FakeStore;
  constructor(options?: { tokenStore?: FakeStore }) {
    this.store = options!.tokenStore!;
    this.profile = client.profile;
    this.activities = client.activities;
    this.wellness = client.wellness;
    this.weight = client.weight;
    this.training = client.training;
  }
  async loadTokens() { return true; }
  async login() { if (loginError) throw loginError; this.store.seed({ expires_at: now.getTime() / 1000 + 3600 }); return loginResult; }
  async resumeLogin() { return loginResult; }
}

const actual = await import("@footon/garmin");
const { GarminLoginError } = actual;
void mock.module("@footon/garmin", () => ({
  ...actual, Garmin: FakeGarmin, FileTokenStore: FakeStore, MemoryTokenStore: FakeStore,
}));

const { checkGarminIntegration, runGarminSync, withGarminClaim } = await import("../src/garmin");
const { garminCapabilities } = await import("../src/garmin-capabilities");

const homes: string[] = [];
const connections: StorageConnection[] = [];
const now = new Date("2026-12-01T12:00:00.000Z");
const originalFetch = globalThis.fetch;
globalThis.fetch = (() => { throw new Error("test made a network request"); }) as unknown as typeof fetch;
afterEach(() => {
  for (const connection of connections.splice(0)) connection.close();
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
  fileTokens = {};
  savedSaves.length = 0;
});
afterAll(() => { globalThis.fetch = originalFetch; mock.restore(); });

const key = (date: string) => Number(date.replaceAll("-", ""));
function activity(date: string) {
  return {
    activityId: key(date), activityName: "Run", startTimeGMT: `${date}T12:00:00Z`, startTimeLocal: `${date}T07:00:00`,
    activityType: { typeKey: "running" }, distance: 5000, duration: 1800,
  };
}

function fake(profileId = 101) {
  const calls: string[] = [];
  client = {
    profile: {
      get: async () => { calls.push("profile"); return { profileId }; },
      measurementSystem: async () => "metric",
    },
    activities: {
      count: async () => 1,
      list: async () => [activity("2024-01-01")],
      listByDate: async (date: string) => { calls.push(`activities:${date}`); return [activity(date)]; },
      splits: async () => ({}),
      heartRateInTimezones: async () => ({}),
      powerInTimezones: async () => ({}),
      weather: async () => ({}),
    },
    wellness: {
      restingHeartRate: async (date: string) => [{ calendarDate: date, value: 52 }],
      hrvRange: async (date: string) => ({ hrvSummaries: [{ calendarDate: date, lastNightAvg: 42 }] }),
      sleepDaily: async (date: string) => [{ calendarDate: date, values: { totalSleepTimeInSeconds: 28_800 } }],
    },
    weight: { list: async () => ({ dailyWeightSummaries: [] }) },
    training: { maxMetricsRange: async () => [], readiness: async () => [], racePredictions: async () => ({}) },
  };
  return calls;
}

function fixture(options: { token?: boolean; bound?: boolean } = {}) {
  const home = mkdtempSync(join(tmpdir(), "footon-garmin-"));
  homes.push(home);
  const storage = openStorage(":memory:");
  connections.push(storage);
  migrateDatabase(storage.db);
  const athlete = addAthlete(storage.db, { id: "alice", name: "Alice", timezone: "UTC" });
  if (options.bound !== false) storage.sqlite.query("INSERT INTO identities (platform, external_id, user_id) VALUES ('garmin','101','alice')").run();
  const token = garminTokenPath("alice", home);
  mkdirSync(dirname(token), { recursive: true, mode: 0o700 });
  fileTokens = options.token === false ? undefined : {};
  writeFileSync(token, "{}\n", { mode: 0o600 });
  return { storage, athlete, token, ctx: { db: storage.db, home, now: () => now } };
}

test("incremental runs the scheduled sync and appends default enrichment to the same report", async () => {
  const x = fixture();
  const calls = fake();
  const report = await runGarminSync(x.ctx, x.athlete, { kind: "incremental" });

  expect(report).toMatchObject({ provider: "garmin", dryRun: false, totals: expect.objectContaining({ imported: expect.any(Number) }) });
  expect(report).toHaveProperty("enrichment");
  expect(calls.filter(call => call === "profile")).toHaveLength(2);
});

test("incremental can skip or bound enrichment without changing the base report shape", async () => {
  const x = fixture();
  fake();
  const skipped = await runGarminSync(x.ctx, x.athlete, { kind: "incremental", enrichLimit: null });
  expect(skipped).not.toHaveProperty("enrichment");
  expect(skipped).toMatchObject({ provider: "garmin" });
});

test("dry-run incremental writes no sync state and never enriches", async () => {
  const x = fixture();
  fake();
  const before = fileTokens;
  const report = await runGarminSync(x.ctx, x.athlete, { kind: "incremental", dryRun: true });

  expect(report).toMatchObject({ dryRun: true });
  expect(report).not.toHaveProperty("enrichment");
  expect(fileTokens).toBe(before);
  expect(x.storage.sqlite.query("SELECT COUNT(*) AS count FROM sync_state").get()).toEqual({ count: 0 });
});

test("history and enrichment and metrics keep the existing operation report shapes", async () => {
  const x = fixture();
  fake();
  const history = await runGarminSync(x.ctx, x.athlete, { kind: "history", range: { startDate: "2026-11-30", endDate: "2026-11-30" } });
  expect(history).toMatchObject({ provider: "garmin", range: { startDate: "2026-11-30", endDate: "2026-11-30" } });

  const enrichment = await runGarminSync(x.ctx, x.athlete, { kind: "enrichment", limit: 1 });
  expect(enrichment).toMatchObject({ requested: expect.any(Number), status: "complete" });

  const metrics = await runGarminSync(x.ctx, x.athlete, { kind: "metrics", days: 2 });
  expect(metrics).toMatchObject({ range: { startDate: "2026-11-30", endDate: "2026-12-01" } });
});

test("Personal import is unsupported with no SSO fallback", async () => {
  const x = fixture();
  fake();
  await expect(runGarminSync(x.ctx, x.athlete, { kind: "incremental", method: "personal" }))
    .rejects.toThrow("Personal supports authentication and probe only");
});

test("an active claim blocks a manual workflow before any provider client opens", async () => {
  const x = fixture();
  const calls = fake();
  expect(claimGarmin(x.storage.db, "alice", "other")).toBeDefined();
  try {
    await expect(runGarminSync(x.ctx, x.athlete, { kind: "metrics" }))
      .rejects.toThrow("Another Footon Garmin command");
    expect(calls).toEqual([]);
  } finally { releaseGarmin(x.storage.db, "alice", "other"); }
});

test("withGarminClaim releases the claim after the callback settles", async () => {
  const x = fixture();
  expect(await withGarminClaim(x.storage.db, "alice", async () => "done")).toBe("done");
  expect(x.storage.sqlite.query("SELECT COUNT(*) AS count FROM sync_claims").get()).toEqual({ count: 0 });
});

test("authenticate keeps a saved token unless replace is requested", async () => {
  const x = fixture();
  fake();
  const { authenticateGarminIntegration } = await import("../src/garmin");
  const result = await authenticateGarminIntegration(x.ctx, x.athlete, "sso", {
    credentials: async () => { throw new Error("must not prompt"); },
  });
  expect(result).toEqual({ status: "saved_token_exists" });
});

test("authenticate saves a verified session and records authenticated state", async () => {
  const x = fixture({ token: false });
  const calls = fake();
  const { authenticateGarminIntegration } = await import("../src/garmin");
  let prompted = 0;
  const result = await authenticateGarminIntegration(x.ctx, x.athlete, "sso", {
    credentials: async () => { prompted++; return { email: "a@example.test", password: "fixture" }; },
  });

  expect(result).toEqual({ status: "authenticated" });
  expect(prompted).toBe(1);
  expect(calls).toEqual(["profile"]);
  expect(savedSaves.length).toBe(1);
  expect(garminCapabilities(x.ctx, "alice").find(row => row.method === "sso" && row.operation === "auth"))
    .toMatchObject({ auth: "authenticated" });
});

test("a login failure keeps the typed sanitized error visible", async () => {
  const x = fixture({ token: false });
  fake();
  const { authenticateGarminIntegration } = await import("../src/garmin");
  loginError = new GarminLoginError("sso-login", 401);
  try {
    await authenticateGarminIntegration(x.ctx, x.athlete, "sso", {
      credentials: async () => ({ email: "a@example.test", password: "fixture" }),
    });
    throw new Error("Expected the typed login error");
  } catch (error) {
    expect(error).toBeInstanceOf(GarminLoginError);
    expect(String(error)).toContain("Garmin SSO sign-in failed");
  } finally { loginError = undefined; }
});

test("checkGarminIntegration loads the token in memory and verifies the bound account", async () => {
  const x = fixture();
  fake();
  fileTokens = { expires_at: now.getTime() / 1000 + 3600 };
  const result = await checkGarminIntegration(x.ctx, x.athlete);
  expect(result).toEqual({ ok: true, method: "sso", accountBinding: "bound", checkedAt: now.toISOString() });
});

test("checkGarminIntegration rejects a token that is missing or about to expire", async () => {
  const x = fixture();
  fake();
  fileTokens = { expires_at: now.getTime() / 1000 + 60 };
  await expect(checkGarminIntegration(x.ctx, x.athlete)).rejects.toThrow("expiring; run footon sync import");
});

test("live checks share the athlete claim", async () => {
  const x = fixture();
  fake();
  fileTokens = { expires_at: now.getTime() / 1000 + 3600 };
  expect(claimGarmin(x.storage.db, "alice", "other")).toBeDefined();
  try {
    await expect(checkGarminIntegration(x.ctx, x.athlete)).rejects.toThrow("Another Footon Garmin command");
  } finally { releaseGarmin(x.storage.db, "alice", "other"); }
});

test("checkGarminPersonal enforces the Personal capability before any provider call", async () => {
  const x = fixture({ token: false });
  fake();
  const { checkGarminPersonal } = await import("../src/garmin");
  await expect(checkGarminPersonal(x.ctx, x.athlete, { startDate: "2026-11-29", endDate: "2026-12-01" }))
    .rejects.toThrow("No saved Garmin Personal API key");
});

test("a throttled manual bind leaves the same account cooldown that blocks subsequent imports", async () => {
  const x = fixture({ bound: false });
  const calls = fake();
  const { bindGarmin } = await import("../src/garmin");
  (client.profile as { get: () => Promise<unknown> }).get = async () => {
    calls.push("profile");
    throw new actual.GarminRateLimitError("fixture", 120);
  };
  await expect(bindGarmin(x.ctx, x.athlete)).rejects.toThrow("rate limiting");
  const bind = garminCapabilities(x.ctx, "alice").find(row => row.method === "sso" && row.operation === "bind");
  expect(bind?.cooldownUntil).toBe("2026-12-01T12:02:00.000Z");
  await expect(runGarminSync(x.ctx, x.athlete, { kind: "metrics" })).rejects.toThrow("cooldown is active");
  expect(calls).toEqual(["profile"]);
});
