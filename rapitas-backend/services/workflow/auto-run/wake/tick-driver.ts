/**
 * tick-driver
 *
 * Runs the scheduler tick on events plus a slow fallback timer, never two at once.
 * A wake that arrives mid-run is folded into exactly one follow-up run, and wakes closer
 * than the minimum gap are delayed and merged, so a burst never exceeds the old 12 s cadence.
 * NOT responsible for what a tick does.
 */

/** Periodic run when no event wakes the scheduler. */
export const FALLBACK_TICK_MS = 60_000;

/** Timer functions, injectable for tests. */
export interface DriverClock {
  now: () => number;
  setTimeout: (fn: () => void, ms: number) => unknown;
  clearTimeout: (handle: unknown) => void;
  setInterval: (fn: () => void, ms: number) => unknown;
  clearInterval: (handle: unknown) => void;
}

const realClock: DriverClock = {
  // Read through Date at call time, like the tick guard, so one clock drives both.
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
  setInterval: (fn, ms) => setInterval(fn, ms),
  clearInterval: (h) => clearInterval(h as ReturnType<typeof setInterval>),
};

/** Driver tuning. */
export interface TickDriverOptions {
  /** Periodic run when nothing wakes the driver (60 s). */
  fallbackMs: number;
  /** Minimum time between two run starts (12 s, the former poll period). */
  minGapMs: number;
  /** Told each time a run is wanted while one is still in flight. */
  onBusy?: () => void;
  clock?: DriverClock;
}

/** Serialises scheduler ticks; see file header. */
export class TickDriver {
  private readonly clock: DriverClock;
  private started = false;
  private busy = false;
  private pending = false;
  private lastStart = Number.NEGATIVE_INFINITY;
  private fallback: unknown = null;
  private delayed: unknown = null;

  constructor(
    private readonly run: () => Promise<void>,
    private readonly opts: TickDriverOptions,
  ) {
    this.clock = opts.clock ?? realClock;
  }

  /** Run once now and keep the fallback timer going. Idempotent. */
  start(): void {
    if (this.started) return;
    this.started = true;
    this.fallback = this.clock.setInterval(() => this.request(), this.opts.fallbackMs);
    this.request();
  }

  /** Cancel timers and any pending follow-up. A run already in flight finishes. */
  stop(): void {
    this.started = false;
    this.pending = false;
    if (this.fallback !== null) this.clock.clearInterval(this.fallback);
    if (this.delayed !== null) this.clock.clearTimeout(this.delayed);
    this.fallback = null;
    this.delayed = null;
  }

  /** An event happened: run soon (merged with any run already wanted). */
  wake(): void {
    if (this.started) this.request();
  }

  private request(): void {
    if (!this.started) return;
    if (this.busy) {
      this.pending = true;
      this.opts.onBusy?.();
      return;
    }
    const wait = this.lastStart + this.opts.minGapMs - this.clock.now();
    if (wait > 0) {
      if (this.delayed === null) {
        this.delayed = this.clock.setTimeout(() => {
          this.delayed = null;
          this.request();
        }, wait);
      }
      return;
    }
    void this.execute();
  }

  private async execute(): Promise<void> {
    this.busy = true;
    this.lastStart = this.clock.now();
    try {
      await this.run();
    } catch {
      // The tick logs its own errors; the driver must keep running.
    } finally {
      this.busy = false;
      if (this.pending) {
        this.pending = false;
        this.request();
      }
    }
  }
}
