/**
 * RequestTimingLoopLag
 *
 * Samples how late a short interval timer fires and logs each event-loop stall as
 * one line, with the number of requests handled right after it. A stall is never
 * charged to a request: JavaScript cannot tell a request that arrived during the
 * stall from one that arrived after it. NOT a stall alarm: that is
 * services/system/event-loop-lag-watchdog.
 */
import { createLogger } from '../config/logger';

const log = createLogger('request-timing-loop-lag');

const SAMPLE_INTERVAL_MS = 200;
// Requests handled this soon after a stall was seen are counted on its line.
const AFTER_STALL_WINDOW_MS = 500;
const SUM_WINDOW_MS = 10_000;
// Timer jitter below this is normal on Windows and would only pile up as stalls.
const NOISE_FLOOR_MS = 50;

/** Event-loop lag around one arriving request. */
export interface LoopLagReading {
  /** Sum of the sampled lags over the last 10 s, to expose many short stalls. */
  loopLagLast10sMs: number;
}

/** One stall of the event loop, as logged. */
export interface LoopStall {
  /** Lateness beyond the sample interval; up to 200 ms shorter than the real hold. */
  stallMs: number;
  /** Requests handled within 500 ms of the stall being seen. */
  requestsAfter: number;
}

/**
 * Build a stall detector with its own state.
 *
 * Both the sampler and arriving requests detect, because after a stall either may
 * run first. A hold of 250 ms or less can fall under the noise floor, depending
 * on where in the sample interval it starts.
 *
 * @param now - Monotonic time in ms / 単調増加の時刻
 * @param report - Receives each stall once, after its window closes / 止まり1回につき1回呼ぶ出力先
 * @returns `sample` for the timer and `observeRequest` for each arrival / タイマー用と要求到着用の関数
 */
export function createLoopStallMonitor(now: () => number, report: (stall: LoopStall) => void) {
  let lastSampleAt: number | null = null;
  let samples: Array<{ at: number; lagMs: number }> = [];
  let pending: (LoopStall & { detectedAt: number }) | null = null;

  const flush = (): void => {
    if (!pending) return;
    const { stallMs, requestsAfter } = pending;
    pending = null;
    report({ stallMs: Math.round(stallMs), requestsAfter });
  };

  const detect = (at: number): void => {
    if (pending && at - pending.detectedAt > AFTER_STALL_WINDOW_MS) flush();
    samples = samples.filter((sample) => at - sample.at <= SUM_WINDOW_MS);
    if (lastSampleAt === null) {
      lastSampleAt = at;
      return;
    }
    const lagMs = at - lastSampleAt - SAMPLE_INTERVAL_MS;
    if (lagMs <= NOISE_FLOOR_MS) return;
    // The previous stall's count ends here, so no request is counted twice.
    flush();
    pending = { detectedAt: at, stallMs: lagMs, requestsAfter: 0 };
    samples.push({ at, lagMs });
    lastSampleAt = at;
  };

  return {
    sample(): void {
      const at = now();
      detect(at);
      lastSampleAt = at;
    },
    observeRequest(): LoopLagReading {
      // NOTE: does not move `lastSampleAt` unless a stall is detected — steady
      // traffic would otherwise split a lag into pieces below the noise floor.
      detect(now());
      if (pending) pending.requestsAfter += 1;
      return { loopLagLast10sMs: samples.reduce((sum, sample) => sum + sample.lagMs, 0) };
    },
  };
}

const monitor = createLoopStallMonitor(
  () => performance.now(),
  (stall) => log.warn(stall, 'Event loop held'),
);
let sampling = false;

/**
 * Count one arriving request and read the recent lag, starting the sampler on
 * first use.
 *
 * @returns The lag as seen now / 現時点のイベントループの遅れ
 */
export function readLoopLag(): LoopLagReading {
  if (!sampling) {
    sampling = true;
    setInterval(monitor.sample, SAMPLE_INTERVAL_MS).unref?.();
  }
  return monitor.observeRequest();
}
