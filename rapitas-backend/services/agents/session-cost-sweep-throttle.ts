/**
 * session-cost-sweep-throttle
 *
 * Waiting helpers of the session sweep: an abortable pause and the growing
 * delay used while the deferred-retry queue is full. Not responsible for the
 * sweep itself (session-cost-sweep.ts).
 */

/** Longest wait while the retry queue is full; matches the page-read backoff cap. */
export const THROTTLE_MAX_MS = 60_000;

// NOTE: Only longer pauses are unref'd: under bun test (1.3.13, Windows) an unref'd timer that is
// the only pending work never fires, so the sweep tests spun at ~0.8 core forever (2026-12-07).
const UNREF_MIN_PAUSE_MS = 100;

/** Resolve after `ms`, or as soon as `signal` aborts; a long pause never holds the process. */
export const pause = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal?.aborted) return resolve();
    const t = setTimeout(done, ms);
    if (ms >= UNREF_MIN_PAUSE_MS) (t as { unref?: () => void }).unref?.();
    function done() {
      clearTimeout(t);
      signal?.removeEventListener('abort', done);
      resolve();
    }
    signal?.addEventListener('abort', done, { once: true });
  });

/**
 * Wait before the nth consecutive time the sweep finds the retry queue full.
 *
 * @param hits - Consecutive full-queue checks so far (0 for the first) / 連続して満杯だった回数
 * @param baseMs - First wait / 最初の待ち時間
 * @returns `min(baseMs * 2^hits, 60s)` / 倍々で60秒まで
 */
export function throttleDelayMs(hits: number, baseMs: number): number {
  return Math.min(baseMs * 2 ** Math.min(hits, 30), THROTTLE_MAX_MS);
}
