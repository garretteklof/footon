import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { loadConfiguredUsers, resolveTokenPath, selectConfiguredUser } from "../src/config";

const directories: string[] = [];
afterEach(() => { for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }); });

function writeConfig(value: unknown) {
  const directory = mkdtempSync(join(tmpdir(), "footon-sync-config-"));
  directories.push(directory);
  const path = join(directory, "config.local.json");
  writeFileSync(path, JSON.stringify(value));
  return path;
}

test("configured user selection supports any number of users and returns no credentials", () => {
  const path = writeConfig({
    fdcApiKey: "must-not-be-returned",
    users: {
      alpha: { name: "Alpha", timezone: "UTC", phone: "+15550000001" },
      beta: { name: "Beta", timezone: "America/Los_Angeles", phone: "+15550000002" },
      gamma: { name: "Gamma", timezone: "Europe/London", training: { password: "must-not-be-returned" } },
    },
  });
  const users = loadConfiguredUsers(path);
  expect(users).toHaveLength(3);
  expect(selectConfiguredUser(users, "gamma")).toEqual({ id: "gamma", name: "Gamma", timezone: "Europe/London" });
  expect(JSON.stringify(users)).not.toContain("must-not-be-returned");
});

test("missing users and invalid time zones produce a safe diagnostic", () => {
  const path = writeConfig({ users: { alpha: { name: "Alpha", timezone: "not/a-zone" } } });
  expect(() => loadConfiguredUsers(path)).toThrow("Invalid Footon user configuration");
  expect(() => selectConfiguredUser([], "unknown")).toThrow("No configured Footon users");
});

test("multiple users require an explicit Garmin token store path", () => {
  expect(resolveTokenPath(1, undefined, "/home/tester")).toBe("/home/tester/.garmints");
  expect(resolveTokenPath(3, "/secure/garmin/beta.json", "/home/tester")).toBe("/secure/garmin/beta.json");
  expect(() => resolveTokenPath(3, undefined, "/home/tester")).toThrow("--token-path is required");
});
