import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { addAthlete, garminTokenPath, migrateDatabase, openStorage, type StorageConnection } from "@footon/storage";
import { GarminProviderStopError, recordProviderAuthenticated, recordProviderStop } from "@footon/sync";
import { garminCapabilities, requireGarminCapability, type AppContext } from "../src/garmin-capabilities";
import { personalKeyPath, probeGarminPersonal, savePersonalKey } from "../src/garmin-credentials";

const homes: string[] = [];
const connections: StorageConnection[] = [];
const now = new Date("2026-12-01T12:00:00Z");

afterEach(() => {
  for (const connection of connections.splice(0)) connection.close();
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

function fixture(options: { sso?: boolean; personal?: boolean; bound?: boolean } = {}) {
  const home = mkdtempSync(join(tmpdir(), "footon-capabilities-"));
  homes.push(home);
  const storage = openStorage(":memory:");
  migrateDatabase(storage.db);
  connections.push(storage);
  addAthlete(storage.db, { id: "alice", name: "Alice", timezone: "UTC" });
  if (options.bound !== false) storage.sqlite.query("INSERT INTO identities (platform, external_id, user_id) VALUES ('garmin','101','alice')").run();
  const token = garminTokenPath("alice", home);
  mkdirSync(dirname(token), { recursive: true, mode: 0o700 });
  if (options.sso !== false) writeFileSync(token, "{}\n", { mode: 0o600 });
  if (options.personal) writeFileSync(personalKeyPath(token), "personal-key\n", { mode: 0o600 });
  const ctx: AppContext = { db: storage.db, home, now: () => now };
  return { ...storage, home, ctx, token };
}

function row(ctx: AppContext, method: "sso" | "personal", operation: string) {
  return garminCapabilities(ctx, "alice").find(item => item.method === method && item.operation === operation)!;
}

test("reports one row per method and operation and keeps coexisting credentials distinct", () => {
  const x = fixture({ sso: true, personal: true, bound: true });
  const rows = garminCapabilities(x.ctx, "alice");

  expect(rows).toHaveLength(14);
  expect(row(x.ctx, "sso", "incremental")).toMatchObject({ configured: true, supported: true, binding: "bound", auth: "not_checked" });
  expect(row(x.ctx, "personal", "probe")).toMatchObject({ configured: true, supported: true, binding: "unverified" });
  expect(row(x.ctx, "personal", "incremental")).toMatchObject({ configured: true, supported: false });
});

test("Personal supports auth and probe only, so an unsupported operation never reaches a provider", () => {
  const x = fixture({ sso: false, personal: true, bound: false });
  expect(() => requireGarminCapability(x.ctx, "alice", "personal", "incremental"))
    .toThrow("Personal supports authentication and probe only");
  expect(() => requireGarminCapability(x.ctx, "alice", "personal", "history"))
    .toThrow("Personal supports authentication and probe only");
  expect(row(x.ctx, "personal", "auth")).toMatchObject({ configured: true, supported: true });
});

test("requires configuration and binding offline without claiming live authentication", () => {
  const missing = fixture({ sso: false, bound: false });
  expect(() => requireGarminCapability(missing.ctx, "alice", "sso", "probe")).toThrow("No saved Garmin token");

  const unbound = fixture({ sso: true, bound: false });
  expect(() => requireGarminCapability(unbound.ctx, "alice", "sso", "incremental"))
    .toThrow(GarminProviderStopError);
  expect(row(unbound.ctx, "sso", "probe")).toMatchObject({ configured: true, binding: "not_bound", auth: "not_checked" });
});

test("an SSO account mismatch is a typed binding stop, not a dataset failure", () => {
  const x = fixture();
  recordProviderStop(x.db, "alice", "sso", { kind: "binding", message: "raw provider payload", retryAfter: null }, now);

  expect(row(x.ctx, "sso", "incremental")).toMatchObject({ auth: "binding_failed", lastCheckedAt: now.toISOString() });
  try {
    requireGarminCapability(x.ctx, "alice", "sso", "incremental");
    throw new Error("Expected the preflight to stop");
  } catch (error) {
    expect(error).toBeInstanceOf(GarminProviderStopError);
    expect((error as GarminProviderStopError).stop).toMatchObject({ kind: "binding", retryAfter: null });
  }
});

test("routine credential refreshes cannot clear provider stops; an explicit successful auth does", () => {
  const x = fixture();
  const until = "2026-12-01T13:00:00.000Z";
  recordProviderStop(x.db, "alice", "sso", { kind: "throttle", message: "raw token-value", retryAfter: until }, now);

  expect(row(x.ctx, "sso", "incremental")).toMatchObject({ auth: "rate_limited", cooldownUntil: until });
  try { requireGarminCapability(x.ctx, "alice", "sso", "incremental"); throw new Error("Expected stop"); }
  catch (error) {
    expect((error as GarminProviderStopError).stop).toMatchObject({ kind: "throttle", retryAfter: until });
  }
  expect(JSON.stringify(garminCapabilities(x.ctx, "alice"))).not.toContain("token-value");

  utimesSync(x.token, new Date(now.getTime() + 60_000), new Date(now.getTime() + 60_000));
  expect(row(x.ctx, "sso", "incremental")).toMatchObject({ auth: "rate_limited", cooldownUntil: until });
  expect(() => requireGarminCapability(x.ctx, "alice", "sso", "incremental")).toThrow(GarminProviderStopError);

  recordProviderAuthenticated(x.db, "alice", "sso", new Date(now.getTime() + 60_000));
  expect(row(x.ctx, "sso", "incremental")).toMatchObject({ auth: "authenticated", cooldownUntil: null });
  expect(() => requireGarminCapability(x.ctx, "alice", "sso", "incremental")).not.toThrow();
});

test("expired Personal credentials block probe until the key is replaced", () => {
  const x = fixture({ sso: false, personal: true, bound: false });
  recordProviderStop(x.db, "alice", "personal", { kind: "auth", message: "raw key", retryAfter: null }, now);

  expect(row(x.ctx, "personal", "probe")).toMatchObject({ configured: true, auth: "auth_failed" });
  expect(() => requireGarminCapability(x.ctx, "alice", "personal", "probe")).toThrow(GarminProviderStopError);

  savePersonalKey(x.token, "new-personal-key");
  utimesSync(personalKeyPath(x.token), new Date(now.getTime() + 60_000), new Date(now.getTime() + 60_000));
  expect(row(x.ctx, "personal", "probe")).toMatchObject({ configured: true, auth: "auth_failed" });
  expect(() => requireGarminCapability(x.ctx, "alice", "personal", "probe")).toThrow(GarminProviderStopError);

  recordProviderAuthenticated(x.db, "alice", "personal", new Date(now.getTime() + 60_000));
  expect(row(x.ctx, "personal", "probe")).toMatchObject({ configured: true, auth: "authenticated" });
  expect(() => requireGarminCapability(x.ctx, "alice", "personal", "probe")).not.toThrow();
});

test("Personal probe reads the Personal key and probe endpoints, never the SSO token", async () => {
  const x = fixture({ sso: true, personal: true, bound: true });
  const calls: string[] = [];
  let receivedKey = "";
  const result = await probeGarminPersonal(x.token, { startDate: "2026-11-29", endDate: "2026-12-01" }, key => {
    receivedKey = key;
    return {
      authenticate: async () => { calls.push("authenticate"); },
      profileSettings: async () => ({ userProfilePK: 1 }),
      activities: async () => { calls.push("activities"); return [{}]; },
      hrv: async () => { calls.push("hrv"); return [{}]; },
      sleep: async () => { calls.push("sleep"); return [{}]; },
      weight: async () => { calls.push("weight"); return [{}]; },
      dailySummaries: async () => { calls.push("dailySummaries"); return [{}]; },
      vo2Max: async () => { calls.push("vo2Max"); return [{}]; },
    };
  });

  expect(receivedKey).toBe("personal-key");
  expect(calls).toEqual(["authenticate", "activities", "hrv", "sleep", "weight", "dailySummaries", "vo2Max"]);
  expect(result).toMatchObject({ ok: true, method: "personal", accountBinding: "unverified", syncEnabled: false });
  expect(result.endpoints.profileSettings).toMatchObject({ status: "readable" });
});


test("bind can repair a binding stop but cannot bypass a provider cooldown", () => {
  const x = fixture({ bound: false });
  recordProviderStop(x.db, "alice", "sso", { kind: "binding", message: "fixture", retryAfter: null }, now);
  expect(() => requireGarminCapability(x.ctx, "alice", "sso", "bind")).not.toThrow();
  expect(() => requireGarminCapability(x.ctx, "alice", "sso", "incremental")).toThrow(GarminProviderStopError);
  recordProviderStop(x.db, "alice", "sso", { kind: "throttle", message: "fixture", retryAfter: "2026-12-01T13:00:00.000Z" }, now);
  for (const operation of ["auth", "bind"] as const) {
    expect(() => requireGarminCapability(x.ctx, "alice", "sso", operation)).toThrow(GarminProviderStopError);
  }
});
