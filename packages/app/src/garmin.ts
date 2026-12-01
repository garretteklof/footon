import { randomUUID } from "node:crypto";
import { Garmin, FileTokenStore, GarminLoginError, GarminPersonal, GarminPersonalError, GarminRateLimitError, MemoryTokenStore } from "@footon/garmin";
import { claimGarmin, garminTokenPath, releaseGarmin, wakeDeferredGarminJobs, type Athlete, type FootonDb } from "@footon/storage";
import {
  bindGarminAccount,
  DEFAULT_ENRICH_LIMIT,
  enrichGarminActivities,
  GarminProviderStopError,
  getGarminBinding,
  providerStop,
  recordProviderAuthenticated,
  recordProviderStop,
  requireGarminAccount,
  runGarminHistorySync,
  runGarminIncrementalSync,
  runGarminSync as importGarminRange,
  syncGarminMetrics,
  type EnrichmentReport,
  type GarminMethod,
  type GarminHistoryClient,
  type GarminEnrichClient,
  type GarminMetricsClient,
  type Wait,
  type MetricsReport,
  type SyncReport,
} from "@footon/sync";
import { requireGarminCapability, type AppContext, type GarminOperation } from "./garmin-capabilities";
import { GARMIN_PERSONAL_KEY_SETTINGS, probeGarminPersonal, readPersonalKey, savePersonalKey } from "./garmin-credentials";

/** One atomic claim per athlete for every mutable Garmin operation, manual or scheduled. */
export async function withGarminClaim<T>(db: FootonDb, athleteId: string, work: () => Promise<T>): Promise<T> {
  const owner = `${process.pid}:${randomUUID()}`;
  if (!claimGarmin(db, athleteId, owner)) throw new Error("Another Footon Garmin command is running for this athlete; retry when it finishes");
  try { return await work(); } finally { releaseGarmin(db, athleteId, owner); }
}

export async function loadGarmin(tokenPath: string, dryRun: boolean): Promise<Garmin> {
  const file = new FileTokenStore(tokenPath);
  const tokens = await file.load();
  if (!tokens) throw new Error("No saved Garmin token; run footon integrations garmin auth");
  const store = dryRun ? new MemoryTokenStore() : file;
  if (dryRun) await store.save(tokens);
  const garmin = new Garmin({ tokenStore: store });
  if (!await garmin.loadTokens()) throw new Error("Could not load Garmin tokens");
  return garmin;
}

/** Runs under the caller's athlete claim, except for explicitly read-only operations. */
export async function runGarminOperation<T>(ctx: AppContext, athleteId: string, method: GarminMethod, operation: GarminOperation, work: () => Promise<T>, readOnly = false): Promise<T> {
  requireGarminCapability(ctx, athleteId, method, operation);
  try { return await work(); }
  catch (error) {
    if (error instanceof GarminProviderStopError) throw error; // Already persisted or not a new observation.
    const now = ctx.now();
    const stop = providerStop(error instanceof GarminLoginError && error.httpStatus === 429 ? new GarminRateLimitError(error.message) : error, now);
    // A rejected replacement does not invalidate an existing saved session.
    if (stop && !readOnly && (operation !== "auth" || stop.kind === "throttle")) recordProviderStop(ctx.db, athleteId, method, stop, now);
    if (stop && !(error instanceof GarminLoginError || error instanceof GarminPersonalError)) throw new GarminProviderStopError(stop);
    throw error;
  }
}

export type GarminImportClient = GarminHistoryClient & GarminEnrichClient & GarminMetricsClient;
type Range = { startDate: string; endDate: string };

/** Same import operations; callers choose the scope and how to present the reports. */
export function garminImports(ctx: AppContext, user: Athlete, garmin: GarminImportClient, options: { dryRun?: boolean; onProgress?: (message: string) => void; wait?: Wait } = {}) {
  const shared = { db: ctx.db, user, garmin, now: ctx.now(), ...options };
  return {
    incremental: (lookbackDays?: number) => runGarminIncrementalSync({ ...shared, lookbackDays }),
    recent: (range: Range) => importGarminRange({ ...shared, range }),
    history: (range: Range | "all") => runGarminHistorySync({ ...shared, ...(range === "all" ? { all: true } : { range }) }),
    enrichment: (limit = DEFAULT_ENRICH_LIMIT, range?: Range) => enrichGarminActivities({ ...shared, limit, range }),
    metrics: (days?: number) => syncGarminMetrics({ ...shared, days }),
  };
}

export type GarminSyncRequest =
  | {
    kind: "incremental";
    method?: GarminMethod;
    lookbackDays?: number;
    dryRun?: boolean;
    /** undefined uses the default limit; null skips enrichment. */
    enrichLimit?: number | null;
  }
  | {
    kind: "history";
    method?: GarminMethod;
    dryRun?: boolean;
    all?: true;
    range?: { startDate: string; endDate: string };
  }
  | { kind: "enrichment"; method?: GarminMethod; limit?: number; range?: { startDate: string; endDate: string } }
  | { kind: "metrics"; method?: GarminMethod; days?: number };

/** Manual import workflows: every request reuses the scheduled sync operations and their report shapes. */
export type GarminSyncResult = SyncReport | (SyncReport & { enrichment: EnrichmentReport }) | EnrichmentReport | MetricsReport;

export async function runGarminSync(
  ctx: AppContext, athlete: Athlete, request: GarminSyncRequest, onProgress?: (message: string) => void,
): Promise<GarminSyncResult> {
  const method = request.method ?? "sso";
  const dryRun = "dryRun" in request && request.dryRun === true;
  if (request.kind === "history" && !!request.all === !!request.range) throw new Error("Choose all history or one explicit date range");
  const work = () => runGarminOperation(ctx, athlete.id, method, request.kind, async () => {
    const garmin = await loadGarmin(garminTokenPath(athlete.id, ctx.home), dryRun);
    const imports = garminImports(ctx, athlete, garmin, { dryRun, onProgress });
    switch (request.kind) {
      case "incremental": {
        const report = await imports.incremental(request.lookbackDays);
        if (report.stop || dryRun || request.enrichLimit === null) return report;
        const enrichment = await runGarminOperation(ctx, athlete.id, method, "enrichment", () => imports.enrichment(request.enrichLimit ?? undefined));
        return { ...report, enrichment };
      }
      case "history": return imports.history(request.all ? "all" : request.range!);
      case "enrichment": return imports.enrichment(request.limit, request.range);
      case "metrics": return imports.metrics(request.days);
    }
  }, dryRun);
  return dryRun ? work() : withGarminClaim(ctx.db, athlete.id, work);
}

export type GarminAuthCallback = {
  replace?: boolean;
  /** SSO prompts. */
  credentials?(): Promise<{ email: string; password: string }>;
  askMfa?(): Promise<string>;
  /** Personal API key prompt. */
  personalKey?(): Promise<string>;
};

/**
 * The CLI supplies prompts only. The App owns the claim, capability preflight,
 * binding verification, provider-state update, and deferred-job resume.
 */
export async function authenticateGarminIntegration(
  ctx: AppContext,
  athlete: Athlete,
  method: GarminMethod,
  callback: GarminAuthCallback,
) {
  return withGarminClaim(ctx.db, athlete.id, () => runGarminOperation(ctx, athlete.id, method, "auth", async () => {
    const tokenPath = garminTokenPath(athlete.id, ctx.home);
    const result = method === "personal"
      ? await authenticatePersonal(tokenPath, callback)
      : await authenticateSso(ctx, athlete, tokenPath, callback);
    if (result.status === "authenticated") {
      recordProviderAuthenticated(ctx.db, athlete.id, method, ctx.now());
      if (method === "sso") resumeDeferredGarminJobs(ctx, athlete.id);
    }
    return result;
  }));
}

async function authenticateSso(ctx: AppContext, athlete: Athlete, tokenPath: string, callback: GarminAuthCallback) {
  const tokenStore = new FileTokenStore(tokenPath);
  if (!callback.replace && await tokenStore.load()) return { status: "saved_token_exists" } as const;
  if (!callback.credentials) throw new Error("Garmin SSO authentication requires email and password prompts");
  const { email, password } = await callback.credentials();
  const candidate = new MemoryTokenStore();
  const garmin = new Garmin({ tokenStore: candidate });
  const response = await garmin.login(email, password).catch((error: unknown) => {
    if (error instanceof GarminLoginError) throw error;
    throw new Error("Garmin sign-in could not be completed; no session was saved");
  });
  if (response.status === "mfa_required") {
    if (!callback.askMfa) throw new Error("Garmin MFA requires an interactive terminal; run the auth command from a terminal");
    const code = await callback.askMfa();
    try { await garmin.resumeLogin(code); }
    catch (error) {
      if (error instanceof GarminLoginError) throw error;
      throw new Error("Garmin verification could not be completed; no session was saved");
    }
  } else if (response.status !== "success") throw new Error("Garmin authentication failed");
  if (getGarminBinding(ctx.db, athlete.id)) await requireGarminAccount(ctx.db, athlete.id, garmin);
  const tokens = await candidate.load();
  if (!tokens) throw new Error("Garmin did not return reusable tokens");
  await tokenStore.save(tokens);
  return { status: "authenticated" } as const;
}

async function authenticatePersonal(tokenPath: string, callback: GarminAuthCallback) {
  if (!callback.replace && readPersonalKey(tokenPath) !== undefined) return { status: "saved_key_exists", method: "personal" } as const;
  if (!callback.personalKey) throw new Error(`Garmin Personal API setup requires a hidden terminal prompt. Create a key at ${GARMIN_PERSONAL_KEY_SETTINGS}`);
  const key = (await callback.personalKey()).trim();
  await new GarminPersonal({ apiKey: key }).authenticate();
  savePersonalKey(tokenPath, key);
  return { status: "authenticated", method: "personal", syncEnabled: false } as const;
}

export type GarminIntegrationCheck = {
  ok: true;
  method: "sso";
  accountBinding: "bound";
  checkedAt: string;
};

/**
 * Live SSO diagnostic through the same claim and capability preflight as every
 * other operation. The token is loaded into memory so a check never refreshes it.
 */
export async function checkGarminIntegration(ctx: AppContext, athlete: Athlete): Promise<GarminIntegrationCheck> {
  return withGarminClaim(ctx.db, athlete.id, () => runGarminOperation(ctx, athlete.id, "sso", "probe", async () => {
    const tokenPath = garminTokenPath(athlete.id, ctx.home);
    const saved = await new FileTokenStore(tokenPath).load();
    if (!saved || saved.expires_at <= ctx.now().getTime() / 1000 + 120) {
      throw new Error("Garmin token is unavailable or expiring; run footon sync import to refresh it");
    }
    await requireGarminAccount(ctx.db, athlete.id, await loadGarmin(tokenPath, true));
    return { ok: true, method: "sso", accountBinding: "bound", checkedAt: ctx.now().toISOString() };
  }));
}

/** Personal probe through the same capability preflight; it never reads the SSO token. */
export async function checkGarminPersonal(ctx: AppContext, athlete: Athlete, range: { startDate: string; endDate: string }) {
  return runGarminOperation(ctx, athlete.id, "personal", "probe", () => probeGarminPersonal(garminTokenPath(athlete.id, ctx.home), range), true);
}

/** Verifies and binds the saved SSO account, then clears a binding stop. */
export async function bindGarmin(ctx: AppContext, athlete: Athlete) {
  return withGarminClaim(ctx.db, athlete.id, () => runGarminOperation(ctx, athlete.id, "sso", "bind", async () => {
    await bindGarminAccount(ctx.db, athlete, await loadGarmin(garminTokenPath(athlete.id, ctx.home), false));
    recordProviderAuthenticated(ctx.db, athlete.id, "sso", ctx.now());
    resumeDeferredGarminJobs(ctx, athlete.id);
    return { bound: true };
  }));
}
export function resumeDeferredGarminJobs(ctx: AppContext, athleteId: string) {
  return wakeDeferredGarminJobs(ctx.db, athleteId, ctx.now());
}
