import { getAthlete, garminTokenPath } from "@footon/storage";
import {
  getGarminBinding,
  GarminProviderStopError,
  readProviderState,
  type GarminMethod,
  type ProviderStop,
  type ProviderStopKind,
} from "@footon/sync";
import { garminCredentialEvidence } from "./garmin-credentials";

import type { AppContext } from "./workflows";
export type { AppContext } from "./workflows";

export const GARMIN_OPERATIONS = ["auth", "probe", "bind", "history", "incremental", "enrichment", "metrics"] as const;
export type GarminOperation = typeof GARMIN_OPERATIONS[number];

export type GarminAuthOutcome = "not_checked" | "authenticated" | "auth_failed" | "rate_limited" | "binding_failed" | "transient_failed";
export type GarminBindingEvidence = "bound" | "not_bound" | "unverified";

export type GarminCapability = {
  method: GarminMethod;
  operation: GarminOperation;
  /** Presence of a credential file; never proof that the provider accepts it. */
  configured: boolean;
  /** Last observed outcome, or not_checked when this host never tried. */
  auth: GarminAuthOutcome;
  binding: GarminBindingEvidence;
  /** The method and operation are supported by Footon's verified matrix. */
  supported: boolean;
  cooldownUntil: string | null;
  lastCheckedAt: string | null;
};

export class GarminCapabilityError extends Error {
  constructor(readonly reason: "configuration" | "unsupported", message: string) {
    super(message);
    this.name = "GarminCapabilityError";
  }
}

const PERSONAL_OPERATIONS = new Set<GarminOperation>(["auth", "probe"]);
const IMPORT_OPERATIONS = new Set<GarminOperation>(["history", "incremental", "enrichment", "metrics"]);

function authOutcome(state: ProviderStopKind | "authenticated" | undefined): GarminAuthOutcome {
  if (state === "authenticated") return "authenticated";
  if (state === "auth") return "auth_failed";
  if (state === "throttle") return "rate_limited";
  if (state === "binding") return "binding_failed";
  if (state === "transient") return "transient_failed";
  return "not_checked";
}

/** One row per method and operation; entirely offline. */
export function garminCapabilities(ctx: AppContext, athleteId: string): GarminCapability[] {
  if (!getAthlete(ctx.db, athleteId)) throw new Error(`Unknown athlete ${athleteId}`);
  const tokenPath = garminTokenPath(athleteId, ctx.home);
  const evidence = garminCredentialEvidence(tokenPath);
  const now = ctx.now().toISOString();
  const binding: GarminBindingEvidence = getGarminBinding(ctx.db, athleteId) ? "bound" : "not_bound";
  const methods: GarminMethod[] = ["sso", "personal"];
  return methods.flatMap(method => {
    const file = evidence[method];
    const state = readProviderState(ctx.db, athleteId, method);
    const cooldownUntil = state?.cooldownUntil && state.cooldownUntil > now ? state.cooldownUntil : null;
    return GARMIN_OPERATIONS.map(operation => ({
      method,
      operation,
      configured: file,
      auth: authOutcome(state?.outcome),
      binding: method === "personal" ? "unverified" : binding,
      supported: method === "sso" || PERSONAL_OPERATIONS.has(operation),
      cooldownUntil,
      lastCheckedAt: state?.checkedAt ?? null,
    }));
  });
}

function stopFor(capability: GarminCapability): ProviderStop | undefined {
  if (capability.cooldownUntil) {
    return { kind: "throttle", message: "Garmin rate limit cooldown is active; provider calls are deferred", retryAfter: capability.cooldownUntil };
  }
  if (capability.operation === "auth") return undefined;
  if (capability.auth === "auth_failed") return { kind: "auth", message: "Garmin authentication failed; re-authenticate or check account access", retryAfter: null };
  if (capability.auth === "binding_failed" && capability.operation !== "bind") return { kind: "binding", message: "The authenticated Garmin account does not match this Footon athlete", retryAfter: null };
  return undefined;
}

/**
 * Offline preflight for manual and scheduled calls. A pass is not live
 * authentication evidence; it only proves configuration and known state.
 */
export function requireGarminCapability(
  ctx: AppContext,
  athleteId: string,
  method: GarminMethod,
  operation: GarminOperation,
): GarminCapability {
  const capability = garminCapabilities(ctx, athleteId).find(row => row.method === method && row.operation === operation);
  if (!capability) throw new GarminCapabilityError("unsupported", `Unknown Garmin operation ${operation}`);
  if (!capability.supported) {
    throw new GarminCapabilityError("unsupported", method === "personal"
      ? "Garmin Personal supports authentication and probe only; import requires verified identity, endpoints, units, and provenance"
      : `Garmin SSO does not support ${operation}`);
  }
  if (operation !== "auth" && !capability.configured) {
    throw new GarminCapabilityError("configuration", method === "personal" ? "No saved Garmin Personal API key; run footon integrations garmin auth --method personal" : "No saved Garmin token; run footon integrations garmin auth");
  }
  const stop = stopFor(capability);
  if (stop) throw new GarminProviderStopError(stop);
  if (method === "sso" && IMPORT_OPERATIONS.has(operation) && capability.binding !== "bound") {
    throw new GarminProviderStopError({ kind: "binding", message: "This Footon athlete is not bound to a Garmin account; run footon integrations garmin bind", retryAfter: null });
  }
  return capability;
}
