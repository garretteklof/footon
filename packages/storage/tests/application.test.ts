import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addAthlete, addSenderMapping, findSenderAthlete, loadSettings, migrateDatabase, openStorage, saveSettings, selectAthlete } from "../src";

test("settings are optional on read and reject unsafe or invalid versions without exposing credentials", () => {
  const dir = mkdtempSync(join(tmpdir(), "footon-settings-"));
  try {
    const path = join(dir, "settings.json");
    expect(loadSettings(dir)).toEqual({ version: 1, finalSurge: {} });
    expect(existsSync(path)).toBe(false);
    saveSettings({ version: 1, fdcApiKey: "fixture-secret", finalSurge: {} }, dir);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(loadSettings(dir).fdcApiKey).toBe("fixture-secret");
    const original = readFileSync(path, "utf8");
    expect(() => saveSettings({ version: 1, fdcApiKey: "", finalSurge: {} }, dir)).toThrow("Invalid Footon settings");
    expect(readFileSync(path, "utf8")).toBe(original);
    chmodSync(path, 0o644);
    expect(() => loadSettings(dir)).toThrow("owner-only");
    chmodSync(path, 0o600);
    writeFileSync(path, JSON.stringify({ version: 0, fdcApiKey: "fixture-secret" }));
    expect(() => loadSettings(dir)).toThrow("Invalid Footon settings");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("athletes are explicit and a normalized sender mapping cannot be reassigned implicitly", () => {
  const conn = openStorage(":memory:");
  try {
    migrateDatabase(conn.db);
    expect(() => selectAthlete(conn.db)).toThrow("No athletes");
    addAthlete(conn.db, { id: "alex", name: "Alex", timezone: "America/Chicago" });
    expect(selectAthlete(conn.db).id).toBe("alex");
    expect(() => addAthlete(conn.db, { id: "alex", name: "Changed", timezone: "UTC" })).toThrow();
    addAthlete(conn.db, { id: "sam", name: "Sam", timezone: "UTC" });
    expect(() => selectAthlete(conn.db)).toThrow("--athlete");
    addSenderMapping(conn.db, "alex", "5551234567");
    expect(() => addSenderMapping(conn.db, "sam", "+15551234567")).toThrow();
    expect(findSenderAthlete(conn.db, "+1 (555) 123-4567")?.id).toBe("alex");
  } finally { conn.close(); }
});

test("settings do not put credentials in an existing publicly writable state directory", () => {
  const dir = mkdtempSync(join(tmpdir(), "footon-settings-"));
  try {
    chmodSync(dir, 0o777);
    expect(() => saveSettings({ version: 1, fdcApiKey: "fixture-secret", finalSurge: {} }, dir)).toThrow("Footon state directory");
    expect(existsSync(join(dir, "settings.json"))).toBe(false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
