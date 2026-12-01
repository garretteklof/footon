/**
 * Base class of every error this library throws, so `instanceof GarminError` catches them all.
 * `name` is the concrete subclass's name.
 */
export class GarminError extends Error {
  /** `options.cause` is the underlying error, if any. */
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = new.target.name;
    Error.captureStackTrace?.(this, new.target);
  }
}

/** Authentication failed or the account is not authorized for this request. */
export class GarminAuthError extends GarminError {}

const authStages = {
  "sso-bootstrap": "SSO session setup",
  "sso-login": "SSO sign-in",
  "mfa-verification": "MFA verification",
  "token-exchange": "OAuth token exchange",
} as const;
export type GarminLoginStage = keyof typeof authStages;

// Only known status codes can leave the authentication boundary. Provider
// messages, arbitrary status strings and transport causes may carry secrets.
const authStatusHints = new Map<string, string>([
  ["SUCCESSFUL", ""],
  ["MFA_REQUIRED", "Complete the verification challenge."],
  ["INVALID_CREDENTIALS", "Garmin rejected sign-in. Check whether Garmin Connect accepts the credentials and requires any account action."],
  ["INVALID_LOGIN_CREDENTIALS", "Garmin rejected sign-in. Check whether Garmin Connect accepts the credentials and requires any account action."],
  ["ACCOUNT_LOCKED", "Check account access in Garmin Connect before retrying."],
  ["CAPTCHA_REQUIRED", "Complete Garmin's account challenge in Garmin Connect before retrying."],
  ["RECONSENT_REQUIRED", "Review the account's consent prompts in Garmin Connect before retrying."],
  ["INVALID_MFA_CODE", "Check the verification code before retrying."],
  ["INVALID_MFA_METHOD", "Check the account's verification method in Garmin Connect."],
  ["MFA_CODE_EXPIRED", "The verification code expired; start a new sign-in when ready."],
  ["invalid_client", "Garmin rejected the OAuth client, not the account password."],
  ["invalid_grant", "Garmin rejected the service ticket during token exchange."],
  ["unauthorized_client", "Garmin did not authorize this OAuth client."],
  ["unsupported_grant_type", "Garmin did not accept the OAuth grant type."],
  ["invalid_request", "Garmin did not accept the OAuth request."],
  ["access_denied", "Garmin denied access at this stage."],
  ["server_error", "Garmin reported a server error."],
  ["temporarily_unavailable", "Garmin's authentication service is temporarily unavailable."],
]);

/** Safe to render; does not retain a raw response body, URL, or cause. */
export class GarminLoginError extends GarminAuthError {
  readonly providerStatus?: string;

  constructor(readonly stage: GarminLoginStage, readonly httpStatus?: number, rawStatus?: unknown, detail?: "unreachable" | "malformed" | "missing-ticket" | "invalid-tokens") {
    const providerStatus = rawStatus === undefined ? undefined : typeof rawStatus === "string" && authStatusHints.has(rawStatus) ? rawStatus : "UNKNOWN";
    const reason = httpStatus === 429 ? "Garmin rate-limited authentication. Wait before trying again."
      : detail === "unreachable" ? "Could not reach Garmin. Check the connection before retrying."
      : detail === "malformed" ? "Garmin did not return the expected JSON object."
      : detail === "missing-ticket" ? "Garmin reported success without a service ticket."
      : detail === "invalid-tokens" ? "Garmin did not return a usable token pair and expiry."
      : (providerStatus && authStatusHints.get(providerStatus)) || (httpStatus === 403 ? "Garmin refused this request. Check account access in Garmin Connect before retrying." : "Garmin did not complete this step.");
    const status = [httpStatus === undefined ? undefined : `HTTP ${httpStatus}`, providerStatus].filter(Boolean).join(", ");
    super(`Garmin ${authStages[stage]} failed${status ? ` (${status})` : ""}. ${reason}`);
    this.providerStatus = providerStatus;
  }
}


/** A network or resource-level operation failed. Inspect `cause` when present. */
export class GarminConnectionError extends GarminError {}

/**
 * Garmin returns a bare 403 when an endpoint requires Connect+.
 * The nutrition resource checks `hasConnectPlus()` when possible.
 * This error separates missing subscriptions from expired sessions.
 */
export class GarminConnectPlusRequiredError extends GarminError {
  /** Thrown by the methods that need Connect+; `cause` is the 403, when there was one. */
  constructor(
    /** The `Garmin` method that was called. */
    readonly method: string,
    options?: { cause?: unknown },
  ) {
    super(
      `${method} needs a Garmin Connect+ subscription, and this account does not have one. ` +
        "Connect+ is bought in the Garmin Connect app and needs a paired Garmin device.",
      options,
    );
  }
}

/** 429. `retryAfter` is seconds, taken from the Retry-After header when present. */
export class GarminRateLimitError extends GarminError {
  constructor(
    message: string,
    /** Seconds to wait before retrying, from the `Retry-After` header; absent without one. */
    readonly retryAfter?: number,
    options?: { cause?: unknown; observedAt?: number },
  ) {
    super(message, options);
    this.observedAt = options?.observedAt;
  }

  readonly observedAt?: number;
}

/** Any other non-2xx response. */
export class GarminHttpError extends GarminError {
  constructor(
    message: string,
    /** The HTTP status code. */
    readonly status: number,
    /** The URL that was requested. */
    readonly url: string,
    /** The response body, as text. */
    readonly body: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
  }
}
