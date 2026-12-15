/**
 * keyed-retry-queue.test-helpers
 *
 * Manual clock shared by the retry queue's unit and entry-point tests: it
 * replaces the global timers so minutes of backoff run instantly.
 * Not used by production code.
 */

/** Handle of an installed manual clock. */
export interface FakeClock {
  /** Fire, in time order, every timer due up to `ms` and let its job settle. */
  advanceTo(ms: number): Promise<void>;
  /** Current manual time in ms since install. */
  now(): number;
  /** Timers still armed. */
  armed(): number;
  /** Put the real timers back; must run after every test that installed it. */
  restore(): void;
}

/** Let every pending microtask chain finish (setImmediate is not faked). */
export const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

/**
 * Replace setTimeout / clearTimeout with a manual clock.
 *
 * @returns The clock handle / 時計のハンドル
 */
export function installFakeClock(): FakeClock {
  const real = { set: globalThis.setTimeout, clear: globalThis.clearTimeout };
  const timers = new Map<number, { at: number; fn: () => void }>();
  let now = 0;
  let seq = 0;
  globalThis.setTimeout = ((fn: () => void, ms = 0) => {
    timers.set(++seq, { at: now + ms, fn });
    return seq;
  }) as unknown as typeof setTimeout;
  globalThis.clearTimeout = ((id: number) => {
    timers.delete(id);
  }) as unknown as typeof clearTimeout;
  return {
    async advanceTo(ms) {
      await settle();
      for (;;) {
        let next: [number, { at: number; fn: () => void }] | undefined;
        for (const t of timers) if (t[1].at <= ms && (!next || t[1].at < next[1].at)) next = t;
        if (!next) break;
        timers.delete(next[0]);
        now = next[1].at;
        next[1].fn();
        await settle();
      }
      now = ms;
    },
    now: () => now,
    armed: () => timers.size,
    restore() {
      globalThis.setTimeout = real.set;
      globalThis.clearTimeout = real.clear;
    },
  };
}
