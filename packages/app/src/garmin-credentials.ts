import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, type Stats } from "node:fs";
import { dirname, join } from "node:path";
import { GarminPersonal, GarminPersonalError } from "@footon/garmin";

/**
 * Personal API credentials live beside the SSO token file, never inside it.
 * Only the app boundary reads or writes these files; the CLI keeps the prompt.
 */
export const GARMIN_PERSONAL_KEY_SETTINGS = "https://connect.garmin.com/app/settings/personalApiToken";

export function personalKeyPath(ssoPath: string) {
  return join(dirname(ssoPath), "personal-api.key");
}

function privateFile(stat: Stats) {
  return stat.isFile() && !(stat.mode & 0o077) && (!process.getuid || stat.uid === process.getuid());
}

export function readPersonalKey(ssoPath: string): string | undefined {
  const path = personalKeyPath(ssoPath);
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

export function hasPersonalKey(ssoPath: string) {
  return existsSync(personalKeyPath(ssoPath));
}

export function clearPersonalKey(ssoPath: string) {
  rmSync(personalKeyPath(ssoPath), { force: true });
}

/** Atomically stores an already-validated Personal API key. */
export function savePersonalKey(ssoPath: string, key: string) {
  const path = personalKeyPath(ssoPath);
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || (stat.mode & 0o077) || (process.getuid && stat.uid !== process.getuid())) {
    throw new Error("Garmin athlete credential directory must be owner-only");
  }
  const tmp = `${path}.${crypto.randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, `${key.trim()}\n`, { mode: 0o600, flag: "wx" });
    renameSync(tmp, path);
  } finally { rmSync(tmp, { force: true }); }
}

export type CredentialFileEvidence = { configured: boolean; modifiedAt: string | null };

function fileEvidence(path: string): CredentialFileEvidence {
  try {
    const stat = statSync(path);
    return stat.isFile() ? { configured: true, modifiedAt: new Date(stat.mtimeMs).toISOString() } : { configured: false, modifiedAt: null };
  } catch { return { configured: false, modifiedAt: null }; }
}

/** Presence is configuration evidence, never proof that the provider accepts it. */
export function garminCredentialEvidence(ssoPath: string) {
  return {
    sso: fileEvidence(ssoPath),
    personal: fileEvidence(personalKeyPath(ssoPath)),
  };
}

export type PersonalProbeClient = {
  authenticate(): Promise<void>;
  profileSettings(): Promise<Record<string, unknown>>;
  activities(from: string, to: string, maxPages?: number): Promise<unknown[]>;
  hrv(from: string, to: string): Promise<unknown[]>;
  sleep(from: string, to: string): Promise<unknown[]>;
  weight(from: string, to: string): Promise<unknown[]>;
  dailySummaries(from: string, to: string): Promise<unknown[]>;
  vo2Max(from: string, to: string): Promise<unknown[]>;
};

export type PersonalProbe = {
  ok: boolean;
  method: "personal";
  range: { startDate: string; endDate: string };
  endpoints: Record<string, unknown>;
  accountBinding: "unverified";
  syncEnabled: false;
};

/**
 * Read-only Personal API probe. It never creates an SSO client, and a 429 stops
 * later endpoints so the probe cannot become a retry storm.
 */
export async function probeGarminPersonal(
  ssoPath: string,
  range: { startDate: string; endDate: string },
  createClient: (apiKey: string) => PersonalProbeClient = apiKey => new GarminPersonal({ apiKey }),
): Promise<PersonalProbe> {
  const { startDate, endDate } = range;
  if (Temporal.PlainDate.from(startDate).until(endDate).days > 6) throw new Error("Choose at most seven dates for a Personal API check");
  const key = readPersonalKey(ssoPath);
  if (!key) throw new Error("No saved Garmin Personal API key; run footon garmin auth --method personal");
  const api = createClient(key);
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
