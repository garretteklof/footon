import { and, asc, eq, exists, gt, inArray, isNull, lte, sql } from "drizzle-orm";
import type { FootonDb } from "./client";
import { syncClaims, syncJobs, type JobKind, type SyncClaim, type SyncJob } from "./job-schema";

const GARMIN = "garmin";

export type JobKey = { userId: string; provider: string; method: string; kind: JobKind };
export type JobOutcome = {
  status: "complete" | "partial" | "failed" | "empty" | "deferred";
  /** A controlled reason for deferral; storage does not choose retry policy. */
  deferredBy?: "auth" | "binding" | "throttle" | "transient" | "cooldown" | "budget";
  /** Chosen by the caller; storage never computes a retry schedule. */
  nextDueAt: string;
  /** Sanitized by the caller before it reaches durable state. */
  error?: string | null;
};

/** A PID we cannot prove dead fails closed, including EPERM and reused PIDs. */
function processAlive(pid: number) {
  if (pid <= 0) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

export function listDueJobs(db: FootonDb, now: string | Date, limit = 100): SyncJob[] {
  const at = typeof now === "string" ? now : now.toISOString();
  return db.select().from(syncJobs).where(and(
    eq(syncJobs.enabled, true),
    lte(syncJobs.nextDueAt, at),
  )).orderBy(
    asc(syncJobs.nextDueAt), asc(syncJobs.userId), asc(syncJobs.provider), asc(syncJobs.method), asc(syncJobs.kind),
  ).limit(limit).all();
}

export function listGarminJobs(db: FootonDb, athleteId: string) {
  return db.select().from(syncJobs).where(and(eq(syncJobs.userId, athleteId), eq(syncJobs.provider, GARMIN))).all();
}

function jobMatches(key: JobKey) {
  return and(eq(syncJobs.userId, key.userId), eq(syncJobs.provider, key.provider),
    eq(syncJobs.method, key.method), eq(syncJobs.kind, key.kind));
}

/** Re-read a candidate after claiming its athlete; the due list is only a snapshot. */
export function getDueJob(db: FootonDb, key: JobKey, now: Date) {
  return db.select().from(syncJobs).where(and(jobMatches(key), eq(syncJobs.enabled, true), lte(syncJobs.nextDueAt, now.toISOString()))).get();
}

/** Makes enabled auth/binding-deferred SSO jobs due after a successful account repair. */
export function wakeDeferredGarminJobs(db: FootonDb, athleteId: string, now: string | Date) {
  const at = typeof now === "string" ? now : now.toISOString();
  return db.update(syncJobs).set({ nextDueAt: at, updatedAt: at, lastOutcome: null, lastError: null }).where(and(
    eq(syncJobs.userId, athleteId),
    eq(syncJobs.provider, GARMIN),
    eq(syncJobs.method, "sso"),
    eq(syncJobs.enabled, true),
    eq(syncJobs.lastOutcome, "deferred"),
    inArray(syncJobs.lastError, ["deferred:auth", "deferred:binding"]),
    gt(syncJobs.nextDueAt, at),
  )).returning({ userId: syncJobs.userId }).all().length;
}

export function claimGarmin(db: FootonDb, athleteId: string, owner: string): SyncClaim | undefined {
  const key = and(eq(syncClaims.userId, athleteId), eq(syncClaims.provider, GARMIN));
  const acquiredAt = new Date().toISOString();
  const existing = db.select().from(syncClaims).where(key).get();
  if (!existing) {
    const inserted = db.insert(syncClaims)
      .values({ userId: athleteId, provider: GARMIN, owner, pid: process.pid, acquiredAt })
      .onConflictDoNothing().returning().get();
    if (inserted) return inserted;
    const winner = db.select().from(syncClaims).where(key).get();
    return winner?.owner === owner ? winner : undefined;
  }
  if (existing.owner === owner) return existing;
  if (processAlive(existing.pid)) return undefined;
  // Only reclaim the exact dead row we observed; a concurrent reclaim wins elsewhere.
  return db.update(syncClaims).set({ owner, pid: process.pid, acquiredAt })
    .where(and(key, eq(syncClaims.owner, existing.owner))).returning().get();
}

export type GarminClaimDiagnostic = {
  userId: string;
  pid: number;
  acquiredAt: string;
  pidStatus: "present_or_unverifiable" | "dead";
};

/** Claim diagnostics omit the owner token but show why an athlete is blocked. */
export function getGarminClaim(db: FootonDb, athleteId: string): GarminClaimDiagnostic | undefined {
  const claim = db.select({ userId: syncClaims.userId, pid: syncClaims.pid, acquiredAt: syncClaims.acquiredAt })
    .from(syncClaims).where(and(eq(syncClaims.userId, athleteId), eq(syncClaims.provider, GARMIN))).get();
  return claim ? { ...claim, pidStatus: processAlive(claim.pid) ? "present_or_unverifiable" : "dead" } : undefined;
}

/** Explicitly releases only an observed claim whose owner PID is provably dead. */
export function recoverDeadGarminClaim(db: FootonDb, athleteId: string) {
  const key = and(eq(syncClaims.userId, athleteId), eq(syncClaims.provider, GARMIN));
  const claim = db.select().from(syncClaims).where(key).get();
  if (!claim) return "no_claim" as const;
  if (processAlive(claim.pid)) return "owner_alive_or_unverifiable" as const;
  return db.delete(syncClaims)
    .where(and(key, eq(syncClaims.owner, claim.owner), eq(syncClaims.pid, claim.pid)))
    .returning({ userId: syncClaims.userId }).get() ? "released" as const : "changed" as const;
}

export function releaseGarmin(db: FootonDb, athleteId: string, owner: string) {
  return !!db.delete(syncClaims)
    .where(and(eq(syncClaims.userId, athleteId), eq(syncClaims.provider, GARMIN), eq(syncClaims.owner, owner)))
    .returning({ userId: syncClaims.userId }).get();
}

/** Pins history discovery once while the caller still owns the athlete claim. */
export function pinHistoryRange(
  db: FootonDb,
  key: JobKey,
  owner: string,
  range: { startDate: string; endDate: string },
): SyncJob | undefined {
  const jobKey = jobMatches(key);
  const owned = exists(db.select({ one: sql`1` }).from(syncClaims).where(and(
    eq(syncClaims.userId, key.userId), eq(syncClaims.provider, key.provider), eq(syncClaims.owner, owner),
  )));
  const updated = db.update(syncJobs).set({ historyStart: range.startDate, historyEnd: range.endDate })
    .where(and(jobKey, isNull(syncJobs.historyStart), isNull(syncJobs.historyEnd), owned)).returning().get();
  if (updated) return updated;
  const current = db.select().from(syncJobs).where(and(jobKey, owned)).get();
  return current?.historyStart && current.historyEnd ? current : undefined;
}

/** Atomic: the claim-owner check and the write are one statement. */
export function finishJob(db: FootonDb, key: JobKey, owner: string, outcome: JobOutcome, now = new Date()) {
  const at = now.toISOString();
  const succeeded = outcome.status === "complete" || outcome.status === "empty";
  const owned = exists(db.select({ one: sql`1` }).from(syncClaims).where(and(
    eq(syncClaims.userId, key.userId), eq(syncClaims.provider, key.provider), eq(syncClaims.owner, owner),
  )));
  return !!db.update(syncJobs).set({
    nextDueAt: outcome.nextDueAt,
    ...(key.kind === "history" && succeeded ? { enabled: false } : {}),
    lastAttemptAt: at,
    lastSuccessAt: succeeded ? at : sql`${syncJobs.lastSuccessAt}`,
    lastOutcome: outcome.status,
    lastError: outcome.status === "deferred" && outcome.deferredBy ? `deferred:${outcome.deferredBy}` : outcome.error ?? null,
    updatedAt: at,
  }).where(and(
    jobMatches(key),
    owned,
  )).returning({ userId: syncJobs.userId }).get();
}
