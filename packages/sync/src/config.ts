import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

export type SyncUser = { id: string; name: string; timezone: string };

const defaultConfigPath = resolve(process.env.FOOTON_CONFIG_PATH ?? join(process.cwd(), "config.local.json"));

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function validTimezone(value: unknown): value is string {
  if (typeof value !== "string" || !value.trim()) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value }).format(0);
    return true;
  } catch {
    return false;
  }
}

export function loadConfiguredUsers(path = defaultConfigPath): SyncUser[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
  } catch {
    throw new Error("Create or repair config.local.json at the Footon repository root");
  }
  const root = object(parsed);
  const configuredUsers = object(root?.users);
  if (!configuredUsers || Object.keys(configuredUsers).length === 0) {
    throw new Error("Configure at least one Footon user in config.local.json");
  }
  const users: SyncUser[] = [];
  for (const [id, raw] of Object.entries(configuredUsers)) {
    const user = object(raw);
    if (!id.trim() || !user || typeof user.name !== "string" || !user.name.trim() || !validTimezone(user.timezone)) {
      throw new Error("Invalid Footon user configuration; check user IDs, names, and time zones");
    }
    users.push({ id, name: user.name.trim(), timezone: user.timezone });
  }
  return users;
}

export function selectConfiguredUser(users: readonly SyncUser[], id: string): SyncUser {
  if (users.length === 0) throw new Error("No configured Footon users; add a user to config.local.json");
  const user = users.find(candidate => candidate.id === id);
  if (!user) throw new Error("The selected user ID is not configured in config.local.json");
  return user;
}

export function resolveTokenPath(userCount: number, explicitPath?: string, home = homedir()): string {
  if (!Number.isInteger(userCount) || userCount < 1) throw new Error("At least one configured Footon user is required");
  if (explicitPath?.trim()) return isAbsolute(explicitPath) ? resolve(explicitPath) : resolve(explicitPath);
  if (userCount > 1) throw new Error("--token-path is required when config.local.json has multiple users");
  return join(home, ".garmints");
}
