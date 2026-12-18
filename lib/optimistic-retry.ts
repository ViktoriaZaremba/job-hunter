/**
 * Optimistic-concurrency retry loop (pure, no DB access).
 *
 * The caller's attempt function reads a row, computes the change and writes
 * it conditionally (e.g. WHERE updated_at = <value read>). It returns
 * { ok: false } when the conditional write matched no row, meaning someone
 * else changed the row in between. We then wait a short jittered delay and
 * try again, up to maxAttempts times.
 */

export type AttemptResult<T> = { ok: true; value: T } | { ok: false };

export interface RetryOptions {
  maxAttempts?: number;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
}

export const DEFAULT_MAX_ATTEMPTS = 5;
const BASE_DELAY_MS = 15;

/**
 * Delay before retry number `attempt` (1 = after the first conflict):
 * exponential base with full jitter on top, e.g. 15–30 ms, 30–60 ms,
 * 60–120 ms, 120–240 ms.
 */
export function retryDelayMs(attempt: number, random: () => number = Math.random): number {
  const base = BASE_DELAY_MS * 2 ** (Math.max(1, attempt) - 1);
  return Math.round(base + base * random());
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export async function runWithOptimisticRetry<T>(
  attemptFn: (attempt: number) => Promise<AttemptResult<T>>,
  options: RetryOptions = {}
): Promise<{ ok: true; value: T; attempts: number } | { ok: false; attempts: number }> {
  const maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
  const sleep = options.sleep ?? defaultSleep;
  const random = options.random ?? Math.random;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const r = await attemptFn(attempt);
    if (r.ok) return { ok: true, value: r.value, attempts: attempt };
    if (attempt < maxAttempts) await sleep(retryDelayMs(attempt, random));
  }
  return { ok: false, attempts: maxAttempts };
}
