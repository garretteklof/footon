import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync, type Stats } from "node:fs";
import { dirname, join } from "node:path";
import { GarminPersonal, GarminPersonalError } from "@footon/garmin";
import type { Prompt } from "./commands";

const keySettings = "https://connect.garmin.com/app/settings/personalApiToken";
const keyPath = (ssoPath: string) => join(dirname(ssoPath), "personal-api.key");

function privateFile(stat: Stats) {
  return stat.isFile() && !(stat.mode & 0o077) && (!process.getuid || stat.uid === process.getuid());
}

function readKey(path: string): string | undefined {
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new Error("Cannot open the Garmin Personal API key file safely");
  }
  try {
    const stat = fstatSync(fd);
    if (!privateFile(stat) || stat.size > 16384) throw new Error("Garmin Personal API key must be in an owner-only regular file");
    const key = readFileSync(fd, "utf8").trim();
    if (!key) throw new Error("Saved Garmin Personal API key is empty");
    return key;
  } finally { closeSync(fd); }
}

export function hasPersonalKey(ssoPath: string) { return existsSync(keyPath(ssoPath)); }

export function clearPersonalKey(ssoPath: string) { rmSync(keyPath(ssoPath), { force: true }); }

export async function authenticatePersonal(ssoPath: string, ask: Prompt | undefined, replace: boolean) {
  const path = keyPath(ssoPath);
  if (!replace && readKey(path) !== undefined) return { status: "saved_key_exists", method: "personal" };
  if (!ask) throw new Error(`Garmin Personal API setup requires a hidden terminal prompt. Create a key at ${keySettings}`);
  const key = (await ask(`Create a key in Garmin Connect: ${keySettings}\nGarmin Personal API key`, true)).trim();
  await new GarminPersonal({ apiKey: key }).authenticate();
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || (stat.mode & 0o077) || (process.getuid && stat.uid !== process.getuid())) throw new Error("Garmin athlete credential directory must be owner-only");
  const tmp = `${path}.${crypto.randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, `${key}\n`, { mode: 0o600, flag: "wx" });
    renameSync(tmp, path);
  } finally { rmSync(tmp, { force: true }); }
  return { status: "authenticated", method: "personal", syncEnabled: false };
}

export async function checkPersonal(ssoPath: string, range: { startDate: string; endDate: string }) {
  const { startDate, endDate } = range;
  if (Temporal.PlainDate.from(startDate).until(endDate).days > 6) throw new Error("Choose at most seven dates for a Personal API check");
  const key = readKey(keyPath(ssoPath));
  if (!key) throw new Error("No saved Garmin Personal API key; run footon garmin auth --method personal");
  const api = new GarminPersonal({ apiKey: key });
  await api.authenticate();
  const probes = {
    profileSettings: () => api.profileSettings(),
    activities: () => api.activities(startDate, endDate, 10),
    hrv: () => api.hrv(startDate, endDate),
    sleep: () => api.sleep(startDate, endDate),
    weight: () => api.weight(startDate, endDate),
    dailySummaries: () => api.dailySummaries(startDate, endDate),
    vo2Max: () => api.vo2Max(startDate, endDate),
  };
  const endpoints: Record<string, unknown> = {};
  let ok = true, throttled = false;
  for (const [name, request] of Object.entries(probes)) {
    if (throttled) { endpoints[name] = { status: "not_checked_after_rate_limit" }; continue; }
    try {
      const result = await request();
      endpoints[name] = { status: "readable", ...(Array.isArray(result) ? { records: result.length } : {}) };
    } catch (error) {
      if (!(error instanceof GarminPersonalError)) throw error;
      ok = false;
      throttled = error.status === 429;
      endpoints[name] = { status: "failed", httpStatus: error.status, reason: error.message };
    }
  }
  return { ok, method: "personal", range, endpoints, accountBinding: "unverified", syncEnabled: false };
}
