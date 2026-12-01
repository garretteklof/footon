import { GarminRateLimitError } from "@footon/garmin";

export type Wait = (ms: number) => Promise<void>;

export const sleepMs: Wait = ms => new Promise<void>(resolve => setTimeout(resolve, ms));

const RATE_LIMIT_RETRIES = 3;
const RATE_LIMIT_WAIT_CAP_SECONDS = 60;

/** Retries Garmin 429s with Retry-After, bounded in attempts and wait time. */
export async function retryRateLimited<T>(
  work: () => Promise<T>,
  onProgress?: (message: string) => void,
  wait: Wait = sleepMs,
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try { return await work(); }
    catch (error) {
      if (!(error instanceof GarminRateLimitError) || attempt >= RATE_LIMIT_RETRIES) throw error;
      const seconds = Math.min(error.retryAfter ?? 2 ** (attempt + 1), RATE_LIMIT_WAIT_CAP_SECONDS);
      onProgress?.(`Garmin rate limit; waiting ${seconds}s`);
      await wait(seconds * 1000);
    }
  }
}
