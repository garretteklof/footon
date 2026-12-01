import { and, eq } from "drizzle-orm";
import {
  GarminAuthError,
  GarminConnectionError,
  GarminError,
  GarminPersonalError,
  GarminRateLimitError,
} from "@footon/garmin";
import { syncState, type FootonDb } from "@footon/storage";
import { GarminBindingError, requireGarminAccount } from "./account";

export type Wait = (ms: number, rateLimited?: boolean) => Promise<void>;

export const sleepMs: Wait = ms => new Promise<void>(resolve => setTimeout(resolve, ms));

const RATE_LIMIT_RETRIES = 3;
const RATE_LIMIT_WAIT_CAP_SECONDS = 60;

/**
 * Retries Garmin 429s with Retry-After, bounded in attempts and wait time.
 * A Retry-After longer than the cap is returned to the caller to defer, never
 * waited on and retried earlier.
 */
export async function retryRateLimited<T>(
  work: () => Promise<T>,
  onProgress?: (message: string) => void,
  wait: Wait = sleepMs,
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try { return await work(); }
    catch (error) {
      if (!(error instanceof GarminRateLimitError) || attempt >= RATE_LIMIT_RETRIES) throw error;
      const seconds = error.retryAfter ?? 2 ** (attempt + 1);
      if (seconds > RATE_LIMIT_WAIT_CAP_SECONDS) throw error;
      onProgress?.(`Garmin rate limit; waiting ${seconds}s`);
      await wait(seconds * 1000, true);
    }
  }
}

export type GarminMethod = "sso" | "personal";
export type ProviderStopKind = "auth" | "throttle" | "binding" | "transient";
export type ProviderStop = {
  kind: ProviderStopKind;
  /** Safe to render; never an upstream exception message. */
  message: string;
  /** ISO deadline when the account may be tried again; only throttling has one. */
  retryAfter: string | null;
};

/** A typed provider outcome that stops every further request for one account. */
export class GarminProviderStopError extends GarminError {
  constructor(readonly stop: ProviderStop) {
    super(stop.message);
    this.name = "GarminProviderStopError";
  }
}

const STOP_DEFAULT_THROTTLE_SECONDS = 60;

/** Maps an exception to an account-level stop; record-level errors stay undefined. */
export function providerStop(error: unknown, now: Date): ProviderStop | undefined {
  if (error instanceof GarminProviderStopError) return error.stop;
  if (error instanceof GarminRateLimitError) {
    const seconds = error.retryAfter ?? STOP_DEFAULT_THROTTLE_SECONDS;
    return {
      kind: "throttle",
      message: "Garmin is rate limiting this account; provider calls are deferred",
      retryAfter: new Date((error.observedAt ?? now.getTime()) + seconds * 1000).toISOString(),
    };
  }
  if (error instanceof GarminPersonalError && (error.status === 429 || error.status === 401 || error.status === 403)) {
    if (error.status === 429) {
      return {
        kind: "throttle",
        message: "Garmin is rate limiting this account; provider calls are deferred",
        retryAfter: new Date(now.getTime() + STOP_DEFAULT_THROTTLE_SECONDS * 1000).toISOString(),
      };
    }
    return { kind: "auth", message: "Garmin rejected the account credentials; re-authenticate", retryAfter: null };
  }
  if (error instanceof GarminBindingError) {
    return { kind: "binding", message: "The authenticated Garmin account does not match this Footon athlete", retryAfter: null };
  }
  if (error instanceof GarminAuthError) {
    return { kind: "auth", message: "Garmin authentication failed; re-authenticate or check account access", retryAfter: null };
  }
  if (error instanceof GarminConnectionError) {
    return { kind: "transient", message: "Garmin could not be reached; a bounded backoff applies", retryAfter: null };
  }
  return undefined;
}

export type ProviderState = {
  outcome: ProviderStopKind | "authenticated";
  checkedAt: string;
  cooldownUntil: string | null;
};

const STOP_DATASET = (method: GarminMethod) => `provider:${method}`;

/** Offline provider-level state used by capability preflight; no raw errors are stored. */
export function readProviderState(db: FootonDb, userId: string, method: GarminMethod): ProviderState | undefined {
  const row = db.select({
    lastError: syncState.lastError,
    lastAttemptAt: syncState.lastAttemptAt,
    deferredUntil: syncState.deferredUntil,
  }).from(syncState).where(and(
    eq(syncState.userId, userId),
    eq(syncState.provider, "garmin"),
    eq(syncState.dataset, STOP_DATASET(method)),
  )).get();
  if (!row) return undefined;
  const outcome = row.lastError;
  if (outcome !== "auth" && outcome !== "throttle" && outcome !== "binding" && outcome !== "transient" && outcome !== "authenticated") return undefined;
  return { outcome, checkedAt: row.lastAttemptAt, cooldownUntil: row.deferredUntil };
}

function writeProviderState(
  db: FootonDb,
  userId: string,
  method: GarminMethod,
  values: { status: "complete" | "failed"; outcome: ProviderState["outcome"] | null; deferredUntil: string | null },
  now: Date,
) {
  const set = { lastAttemptAt: now.toISOString(), status: values.status, lastError: values.outcome, deferredUntil: values.deferredUntil };
  db.insert(syncState).values({ userId, provider: "garmin", dataset: STOP_DATASET(method), ...set })
    .onConflictDoUpdate({ target: [syncState.userId, syncState.provider, syncState.dataset], set }).run();
}

export function recordProviderStop(db: FootonDb, userId: string, method: GarminMethod, stop: ProviderStop, now: Date) {
  writeProviderState(db, userId, method, { status: "failed", outcome: stop.kind, deferredUntil: stop.retryAfter }, now);
}

export function recordProviderAuthenticated(db: FootonDb, userId: string, method: GarminMethod, now: Date) {
  writeProviderState(db, userId, method, { status: "complete", outcome: "authenticated", deferredUntil: null }, now);
}

/** Persist account-level failures from the initial binding probe, not just dataset requests. */
export async function requireVerifiedGarminAccount(
  db: FootonDb,
  userId: string,
  garmin: Parameters<typeof requireGarminAccount>[2],
  now: Date,
  dryRun = false,
): Promise<void> {
  try { await requireGarminAccount(db, userId, garmin); }
  catch (error) {
    const stop = providerStop(error, now);
    if (stop && !dryRun) recordProviderStop(db, userId, "sso", stop, now);
    throw error;
  }
}

/** A live cooldown blocks provider calls without contacting the provider. */
export function activeProviderStop(db: FootonDb, userId: string, method: GarminMethod, now: Date): ProviderStop | undefined {
  const state = readProviderState(db, userId, method);
  if (!state?.cooldownUntil || state.cooldownUntil <= now.toISOString()) return undefined;
  return {
    kind: "throttle",
    message: "Garmin rate limit cooldown is active; provider calls are deferred",
    retryAfter: state.cooldownUntil,
  };
}
