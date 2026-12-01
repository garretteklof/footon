import { GarminAuthError, GarminError } from "./errors";
import type { Activity } from "./types/activities";
import type { HrvDataRange } from "./types/wellness";
import { formatDate } from "./util/date";

const origin = "https://personal.connectapi.garmin.com";
const tokenPath = "/personalapitoken-service/personal-api/personal-api-key/token";

type PersonalFetch = (url: string, init: RequestInit) => Promise<Response>;

type Sleep = { calendarDate?: string; sleepTimeSeconds?: number; userProfilePK?: number };
type Weight = { calendarDate?: string; timestampGMT?: number; weight?: number }; // Official API: kg, not grams.
type Daily = { calendarDate?: string; userProfilePk?: number; heartRate?: { restingValue?: number } };

export class GarminPersonalError extends GarminError {
  constructor(readonly stage: "token" | "data", readonly status?: number, reason = "request failed") {
    super(`Garmin Personal API ${stage}: ${reason}${status === undefined ? "" : ` (HTTP ${status})`}`);
  }
}

function object(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new GarminPersonalError("data", undefined, "unexpected response shape");
  return value as Record<string, unknown>;
}
function rows<T>(value: unknown): T[] {
  if (!Array.isArray(value)) throw new GarminPersonalError("data", undefined, "expected a list");
  return value.map(row => object(row) as T);
}
function dates(from: string, to: string) {
  const startDate = formatDate(from), endDate = formatDate(to);
  if (startDate > endDate) throw new GarminError("Personal API start date must not be after end date");
  return { startDate, endDate };
}

/** Read-only Garmin Personal API client. Credentials never enter the SSO client or cookie jar. */
export class GarminPersonal {
  readonly #key: string;
  readonly #fetch: PersonalFetch;
  readonly #now: () => number;
  #token?: { value: string; exp: number };
  #pending?: Promise<{ value: string; exp: number }>;

  constructor(options: { apiKey: string; fetchImpl?: PersonalFetch; now?: () => number }) {
    this.#key = options.apiKey.trim();
    if (!/^[!-~]+$/.test(this.#key)) throw new GarminAuthError("Expected a nonempty Garmin Personal API key");
    this.#fetch = options.fetchImpl ?? fetch;
    this.#now = options.now ?? (() => Date.now() / 1000);
  }

  async #request(path: string, stage: "token" | "data", authorization: string): Promise<Response> {
    let response: Response;
    try {
      response = await this.#fetch(origin + path, {
        method: stage === "token" ? "POST" : "GET",
        redirect: "error", signal: AbortSignal.timeout(15_000), headers: { Authorization: authorization },
      });
    } catch { throw new GarminPersonalError(stage, undefined, "connection failed or redirect refused"); }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new GarminPersonalError(stage, response.status);
    }
    return response;
  }

  async #exchange(): Promise<{ value: string; exp: number }> {
    const response = await this.#request(tokenPath, "token", `ApiKey ${this.#key}`);
    try {
      const value = (await response.text()).trim();
      if (!/^[\w-]+\.[\w-]+\.[\w-]+$/.test(value)) throw new Error();
      const encoded = value.split(".")[1]!;
      const { exp } = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")) as { exp: unknown };
      if (typeof exp !== "number" || !Number.isFinite(exp) || exp <= this.#now()) throw new Error();
      return this.#token = { value, exp };
    } catch { throw new GarminPersonalError("token", response.status, "Garmin did not return a usable access token"); }
  }

  async #bearer() {
    if (this.#token && this.#token.exp > this.#now() + 60) return this.#token.value;
    this.#pending ??= this.#exchange().finally(() => { this.#pending = undefined; });
    return (await this.#pending).value;
  }

  async authenticate(): Promise<void> { await this.#bearer(); }

  async #data(path: string, params?: Record<string, string>): Promise<unknown> {
    const query = params ? `?${new URLSearchParams(params).toString()}` : "";
    const bearer = await this.#bearer();
    let response: Response;
    try { response = await this.#request(path + query, "data", `Bearer ${bearer}`); }
    catch (error) {
      if (!(error instanceof GarminPersonalError) || error.status !== 401) throw error;
      if (this.#token?.value === bearer) this.#token = undefined;
      response = await this.#request(path + query, "data", `Bearer ${await this.#bearer()}`);
    }
    try { return await response.json(); }
    catch { throw new GarminPersonalError("data", response.status, "expected JSON"); }
  }

  async profileSettings() { return object(await this.#data("/userprofile-service/userprofile/settings")); }

  async activities(from: string, to: string, maxPages = 100): Promise<Activity[]> {
    const range = dates(from, to);
    if (!Number.isSafeInteger(maxPages) || maxPages < 1 || maxPages > 100) throw new GarminError("Invalid Personal API activity page limit");
    const found = new Map<number, Activity>();
    let start = 0;
    for (let page = 0; page < maxPages; page++) {
      const batch = rows<Activity>(await this.#data("/activitylist-service/activities/search/activities", {
        ...range, start: String(start), limit: "100", sortOrder: "desc",
      }));
      if (!batch.length) return [...found.values()];
      let progress = false;
      for (const item of batch) {
        if (!Number.isSafeInteger(item.activityId) || item.activityId <= 0) throw new GarminPersonalError("data", undefined, "invalid activity ID");
        if (!found.has(item.activityId)) { found.set(item.activityId, item); progress = true; }
      }
      if (!progress) throw new GarminPersonalError("data", undefined, "activity pagination did not advance");
      start += batch.length;
    }
    throw new GarminPersonalError("data", undefined, "activity pagination limit reached; narrow the date range");
  }

  async sleep(from: string, to: string) { return rows<Sleep>(await this.#data("/sleep-service/sleep/dailySleepSummariesByDate", dates(from, to))); }
  async weight(from: string, to: string) {
    const { startDate, endDate } = dates(from, to);
    return rows<Weight>(await this.#data(`/weight-service/weight/all/${startDate}/${endDate}`));
  }
  async hrv(from: string, to: string) {
    const { startDate, endDate } = dates(from, to);
    const body = object(await this.#data(`/hrv-service/hrv/daily/${startDate}/${endDate}`));
    return rows<NonNullable<HrvDataRange["hrvSummaries"]>[number]>(body.hrvSummaries);
  }
  async dailySummaries(from: string, to: string) {
    const body = object(await this.#data("/usersummary-service/v2/dailysummaries", dates(from, to)));
    return rows<Daily>(body.data);
  }
  async vo2Max(from: string, to: string) {
    const { startDate, endDate } = dates(from, to);
    return rows<Record<string, unknown>>(await this.#data(`/metrics-service/metrics/maxmet/daily/${startDate}/${endDate}`));
  }
}
