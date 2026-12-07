/**
 * RequestTimingLoopLag
 *
 * Samples how late a short interval timer fires, so a request can tell how long
 * the event loop was held when it arrived. NOT a stall alarm: that is
 * services/system/event-loop-lag-watchdog.
 */

const SAMPLE_INTERVAL_MS = 200;
// A sample this fresh belongs to the stall the arriving request just sat through.
const RECENT_WINDOW_MS = 500;
const SUM_WINDOW_MS = 10_000;
// Timer jitter below this is normal on Windows and would only pile up in the sum.
const NOISE_FLOOR_MS = 50;

/** Event-loop lag seen by one arriving request. */
export interface LoopLagReading {
  /** Estimated time the loop was held at arrival; leans high. */
  waitMs: number;
  /** Sum of the sampled lags over the last 10 s, to expose many short stalls. */
  loopLagLast10sMs: number;
}

let lastSampleAt: number | null = null;
let samples: Array<{ at: number; lagMs: number }> = [];

/** Lag accumulated since the previous sample, beyond the expected interval. */
const overdueMs = (at: number, since: number): number =>
  Math.max(0, at - since - SAMPLE_INTERVAL_MS);

function takeSample(): void {
  const at = performance.now();
  const lagMs = overdueMs(at, lastSampleAt ?? at);
  lastSampleAt = at;
  samples = samples.filter((sample) => at - sample.at <= SUM_WINDOW_MS);
  if (lagMs > NOISE_FLOOR_MS) samples.push({ at, lagMs });
}

/**
 * Read the lag at this instant, starting the sampler on first use.
 *
 * Both orders after a stall are covered: the request may run before the overdue
 * timer (lag not sampled yet) or after it (lag already in the newest sample).
 * Time a socket waits while the loop is running is NOT included.
 *
 * @returns The lag as seen now / 現時点のイベントループの遅れ
 */
export function readLoopLag(): LoopLagReading {
  const at = performance.now();
  if (lastSampleAt === null) {
    lastSampleAt = at;
    setInterval(takeSample, SAMPLE_INTERVAL_MS).unref?.();
  }
  let recent = 0;
  let sum = 0;
  for (const sample of samples) {
    const age = at - sample.at;
    if (age <= RECENT_WINDOW_MS) recent = Math.max(recent, sample.lagMs);
    if (age <= SUM_WINDOW_MS) sum += sample.lagMs;
  }
  return { waitMs: Math.max(overdueMs(at, lastSampleAt), recent), loopLagLast10sMs: sum };
}
