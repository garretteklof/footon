import { constants, closeSync, fstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

export type FinalSurgeCredentials = { email: string; password: string };
export type Settings = { version: 1; fdcApiKey?: string; finalSurge: Record<string, FinalSurgeCredentials> };
export const athleteIdPattern = /^[a-z][a-z0-9_-]*$/;
const empty = (): Settings => ({ version: 1, finalSurge: {} });

export function resolveFootonHome() {
  const dataHome = process.env.XDG_DATA_HOME;
  return resolve(process.env.FOOTON_HOME || (dataHome && isAbsolute(dataHome) ? join(dataHome, "footon") : join(homedir(), ".local", "share", "footon")));
}

export function garminTokenPath(athlete: string, home = resolveFootonHome()) {
  if (!athleteIdPattern.test(athlete)) throw new Error("Invalid athlete ID");
  return join(home, "garmin", athlete, "garmin_tokens.json");
}

function object(x: unknown): x is Record<string, unknown> {
  return typeof x === "object" && x !== null && !Array.isArray(x);
}
function nonblank(x: unknown): x is string { return typeof x === "string" && !!x.trim(); }
function invalid(): never { throw new Error("Invalid Footon settings; expected settings.json version 1"); }

function validated(x: unknown): Settings {
  if (!object(x) || x.version !== 1 || Object.keys(x).some(k => !["version", "fdcApiKey", "finalSurge"].includes(k))) invalid();
  if (x.fdcApiKey !== undefined && !nonblank(x.fdcApiKey)) invalid();
  if (x.finalSurge !== undefined && !object(x.finalSurge)) invalid();
  const result = empty();
  if (x.fdcApiKey) result.fdcApiKey = x.fdcApiKey;
  for (const [id, credentials] of Object.entries(x.finalSurge ?? {})) {
    if (!athleteIdPattern.test(id) || !object(credentials) || Object.keys(credentials).length !== 2
      || !nonblank(credentials.email) || !nonblank(credentials.password)) invalid();
    result.finalSurge[id] = { email: credentials.email, password: credentials.password };
  }
  return result;
}

export function loadSettings(home = resolveFootonHome()): Settings {
  let fd: number;
  try { fd = openSync(join(home, "settings.json"), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return empty();
    throw new Error("Cannot open Footon settings.json; use a regular owner-only file");
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || (process.getuid && stat.uid !== process.getuid()) || (stat.mode & 0o077)) {
      throw new Error("Footon settings.json must be an owner-only regular file");
    }
    let parsed: unknown;
    try { parsed = JSON.parse(readFileSync(fd, "utf8")) as unknown; }
    catch { invalid(); }
    return validated(parsed);
  } finally { closeSync(fd); }
}

export function saveSettings(settings: Settings, home = resolveFootonHome()) {
  const value = validated(settings);
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const directory = statSync(home);
  if ((process.getuid && directory.uid !== process.getuid()) || (directory.mode & 0o022)) {
    throw new Error("Footon state directory must be owned by you and not writable by others");
  }
  const target = join(home, "settings.json"), temporary = join(home, `.settings-${crypto.randomUUID()}`);
  try {
    writeFileSync(temporary, JSON.stringify(value, null, 2) + "\n", { mode: 0o600, flag: "wx" });
    renameSync(temporary, target);
  } catch (error) {
    try { rmSync(temporary, { force: true }); } catch { /* Preserve the original write error. */ }
    throw error;
  }
}

export function finalSurgeCredentials(settings: Settings, athlete: string) {
  return Object.hasOwn(settings.finalSurge, athlete) ? settings.finalSurge[athlete] : undefined;
}
