/**
 * tick-driver.test
 *
 * The theme tick runs on events (merged to at most one per 12 s) and on a 60 s fallback,
 * never twice at once, and not after stop().
 */
import { describe, expect, test } from 'bun:test';
import { TickDriver, type DriverClock } from '../tick-driver';
import { createGuardedDriver } from '../guarded-driver';
import { notifyAutoRunWake, onAutoRunWake, resetAutoRunWake } from '../auto-run-wake';

/** Manual clock: timers fire only when advance() passes their due time. */
function fakeClock() {
  let t = 0;
  let id = 0;
  const timers = new Map<number, { due: number; fn: () => void; every?: number }>();
  const clock: DriverClock = {
    now: () => t,
    setTimeout: (fn, ms) => {
      timers.set(++id, { due: t + ms, fn });
      return id;
    },
    clearTimeout: (h) => void timers.delete(h as number),
    setInterval: (fn, ms) => {
      timers.set(++id, { due: t + ms, fn, every: ms });
      return id;
    },
    clearInterval: (h) => void timers.delete(h as number),
  };
  const advance = async (ms: number) => {
    const end = t + ms;
    for (;;) {
      const next = [...timers.entries()].sort((a, b) => a[1].due - b[1].due)[0];
      if (!next || next[1].due > end) break;
      t = next[1].due;
      if (next[1].every) next[1].due += next[1].every;
      else timers.delete(next[0]);
      next[1].fn();
      await Promise.resolve();
      await Promise.resolve();
    }
    t = end;
  };
  return { clock, advance, timers };
}

function setup(runMs = 0) {
  const fc = fakeClock();
  const state = { runs: 0, active: 0, maxActive: 0, release: null as null | (() => void) };
  const run = async () => {
    state.runs++;
    state.active++;
    state.maxActive = Math.max(state.maxActive, state.active);
    if (runMs < 0) await new Promise<void>((r) => (state.release = r));
    state.active--;
  };
  const driver = new TickDriver(run, { fallbackMs: 60_000, minGapMs: 12_000, clock: fc.clock });
  return { fc, state, driver };
}

describe('TickDriver', () => {
  test('start runs once immediately; with no events it runs once per 60 s', async () => {
    const { fc, state, driver } = setup();
    driver.start();
    await Promise.resolve();
    expect(state.runs).toBe(1);
    await fc.advance(59_000);
    expect(state.runs).toBe(1);
    await fc.advance(1_000);
    expect(state.runs).toBe(2);
    driver.stop();
  });

  test('an event after the minimum gap runs at once', async () => {
    const { fc, state, driver } = setup();
    driver.start();
    await fc.advance(13_000);
    driver.wake();
    await Promise.resolve();
    expect(state.runs).toBe(2);
    driver.stop();
  });

  test('a burst of events inside the gap folds into one run at the gap end', async () => {
    const { fc, state, driver } = setup();
    driver.start();
    await Promise.resolve();
    await fc.advance(2_000);
    for (let i = 0; i < 20; i++) driver.wake();
    expect(state.runs).toBe(1);
    await fc.advance(10_000);
    expect(state.runs).toBe(2);
    driver.stop();
  });

  test('an event during a run never overlaps it; exactly one follow-up runs', async () => {
    const { fc, state, driver } = setup(-1);
    driver.start();
    await Promise.resolve();
    expect(state.active).toBe(1);
    await fc.advance(13_000);
    driver.wake();
    driver.wake();
    driver.wake();
    expect(state.runs).toBe(1);
    state.release?.();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(state.runs).toBe(2);
    state.release?.();
    expect(state.maxActive).toBe(1);
    driver.stop();
  });

  test('after stop, events and timers do nothing and the pending follow-up is dropped', async () => {
    const { fc, state, driver } = setup();
    driver.start();
    await Promise.resolve();
    driver.wake(); // delayed to the gap end
    driver.stop();
    driver.wake();
    await fc.advance(120_000);
    expect(state.runs).toBe(1);
    expect(fc.timers.size).toBe(0);
  });

  test('start is idempotent', async () => {
    const { state, driver } = setup();
    driver.start();
    driver.start();
    await Promise.resolve();
    expect(state.runs).toBe(1);
    driver.stop();
  });

  test('a throwing run does not stop the driver', async () => {
    const fc = fakeClock();
    let runs = 0;
    const driver = new TickDriver(
      async () => {
        runs++;
        throw new Error('boom');
      },
      { fallbackMs: 60_000, minGapMs: 12_000, clock: fc.clock },
    );
    driver.start();
    await fc.advance(61_000);
    expect(runs).toBe(2);
    driver.stop();
  });
});

describe('auto-run-wake', () => {
  test('listeners receive the reason; a throwing listener does not break the others', () => {
    resetAutoRunWake();
    const seen: string[] = [];
    onAutoRunWake(() => {
      throw new Error('bad listener');
    });
    const off = onAutoRunWake((r) => seen.push(r));
    notifyAutoRunWake('queue_changed');
    off();
    notifyAutoRunWake('slot_released');
    expect(seen).toEqual(['queue_changed']);
    resetAutoRunWake();
  });

  test('stop() then start() while a run is in flight starts no second run', async () => {
    const { fc, state, driver } = setup(-1);
    driver.start();
    expect(state.runs).toBe(1);
    driver.stop();
    driver.start();
    await fc.advance(100_000);
    expect([state.runs, state.maxActive]).toEqual([1, 1]);
    state.release?.();
    await fc.advance(20_000);
    expect(state.maxActive).toBe(1);
    expect(state.runs).toBe(2); // the restart request is folded into one follow-up
    driver.stop();
  });
});

describe('a run wanted while one is in flight', () => {
  test('is reported through onBusy each time, and still folded into one follow-up', async () => {
    const { clock, advance } = fakeClock();
    let release: () => void = () => {};
    let runs = 0;
    let busy = 0;
    const driver = new TickDriver(
      () => {
        runs++;
        return new Promise<void>((resolve) => (release = resolve));
      },
      { fallbackMs: 60_000, minGapMs: 12_000, clock, onBusy: () => busy++ },
    );
    driver.start();
    driver.wake();
    driver.wake();
    expect([runs, busy]).toEqual([1, 2]);
    release();
    await advance(12_000);
    expect(runs).toBe(2);
    driver.stop();
  });

  test('the guarded driver never starts a second tick on top of a hung one', async () => {
    let runs = 0;
    const driver = createGuardedDriver(() => {
      runs++;
      return new Promise<void>(() => {});
    }, 0);
    driver.start();
    driver.wake();
    driver.wake();
    await Promise.resolve();
    expect(runs).toBe(1);
    driver.stop();
  });
});

describe('a wake right after a guarded tick ends', () => {
  // The guard lets go of the tick a few microtasks before the driver does. A wake in that
  // window reached the guard through onBusy, found it free and started a tick at once.
  test('waits for the minimum gap like any other wake', async () => {
    let runs = 0;
    const driver = createGuardedDriver(async () => {
      runs++;
      // One wake in every microtask slot after the tick returns, so some land in the window.
      let hop = Promise.resolve();
      for (let i = 0; i < 8; i++) hop = hop.then(() => driver.wake());
    }, 12_000);
    driver.start();
    for (let i = 0; i < 20; i++) await Promise.resolve();
    expect(runs).toBe(1);
    driver.stop();
  });
});
