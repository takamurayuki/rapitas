/**
 * theme-auto-run-scheduler.advance-counts.test
 *
 * Counts how often the REAL scheduler (tick → processRunningThemes → advanceThemeOnce) advances
 * a running theme: once on start, once per merged wake after the 12 s gap, once per 60 s
 * fallback — and 61 times in a simulated quiet hour instead of the former 301 (12 s polling).
 * The clock is the TickDriver's injected one; no real timer is waited for.
 */
import { beforeEach, describe, expect, it } from 'bun:test';
import { TickDriver, FALLBACK_TICK_MS, type DriverClock } from './wake/tick-driver';
import { notifyAutoRunWake, resetAutoRunWake } from './wake/auto-run-wake';
import {
  ThemeAutoRunScheduler,
  internal,
  makeState,
  resetAllMocks,
  resetSchedulerSingleton,
  mockFindByStatuses,
  mockSelectNextTask,
} from './theme-auto-run-scheduler.test-support';

const POLL_MS = 12_000;

/** A driver clock the test advances by hand; timers fire in due order. */
function fakeClock() {
  let t = 1_000_000;
  const timers: { due: number; fn: () => void; every: number | null; id: number }[] = [];
  let nextId = 1;
  const clock: DriverClock = {
    now: () => t,
    setTimeout: (fn, ms) => (timers.push({ due: t + ms, fn, every: null, id: nextId }), nextId++),
    clearTimeout: (h) => void timers.splice(0, timers.length, ...timers.filter((x) => x.id !== h)),
    setInterval: (fn, ms) => (timers.push({ due: t + ms, fn, every: ms, id: nextId }), nextId++),
    clearInterval: (h) => void timers.splice(0, timers.length, ...timers.filter((x) => x.id !== h)),
  };
  const settle = async () => {
    // A real macrotask: the tick awaits mocked I/O that needs more than microtasks to drain.
    await new Promise((r) => setTimeout(r, 2));
  };
  async function advance(ms: number) {
    const end = t + ms;
    for (;;) {
      const next = timers.filter((x) => x.due <= end).sort((a, b) => a.due - b.due)[0];
      if (!next) break;
      t = next.due;
      if (next.every === null) timers.splice(timers.indexOf(next), 1);
      else next.due += next.every;
      next.fn();
      await settle();
    }
    t = end;
    await settle();
  }
  return { clock, advance, settle };
}

function startWithFakeClock() {
  const scheduler = ThemeAutoRunScheduler.getInstance();
  const fake = fakeClock();
  const driver = new TickDriver(() => internal(scheduler).tick(), {
    fallbackMs: FALLBACK_TICK_MS,
    minGapMs: POLL_MS,
    clock: fake.clock,
  });
  (scheduler as unknown as { driver: TickDriver }).driver = driver;
  advanceCalls = 0;
  const original = internal(scheduler).advanceTheme.bind(scheduler);
  internal(scheduler).advanceTheme = (...args: Parameters<typeof original>) => {
    advanceCalls++;
    return original(...args);
  };
  mockSelectNextTask.mockResolvedValue({ found: false, reason: 'all_done' });
  mockFindByStatuses.mockImplementation(async () => [makeState({ currentTaskId: null })]);
  scheduler.start(false);
  return { scheduler, ...fake };
}

/** Every real tick reaches advanceTheme (→ advanceThemeOnce) once per running theme. */
let advanceCalls = 0;
const advances = () => advanceCalls;

beforeEach(() => {
  resetAllMocks();
  resetAutoRunWake();
  resetSchedulerSingleton();
});

describe('advanceThemeOnce call counts through the real scheduler', () => {
  it('start() advances the running theme once', async () => {
    const { scheduler, settle } = startWithFakeClock();
    await settle();
    expect(advances()).toBe(1);
    scheduler.stop();
  });

  it('a wake right after a tick waits for the 12 s gap, then advances exactly once', async () => {
    const { scheduler, advance, settle } = startWithFakeClock();
    await settle();
    notifyAutoRunWake('execution_finished');
    notifyAutoRunWake('queue_changed'); // merged with the first
    await settle();
    expect(advances()).toBe(1);
    await advance(POLL_MS - 1);
    expect(advances()).toBe(1);
    await advance(1);
    expect(advances()).toBe(2);
    scheduler.stop();
  });

  it('with no event the 60 s fallback advances once per minute', async () => {
    const { scheduler, advance, settle } = startWithFakeClock();
    await settle();
    await advance(FALLBACK_TICK_MS - 1);
    expect(advances()).toBe(1);
    await advance(1);
    expect(advances()).toBe(2);
    scheduler.stop();
  });

  it('a quiet hour: 61 advances now, against 301 at the former 12 s polling', async () => {
    const { scheduler, advance, settle } = startWithFakeClock();
    await settle();
    await advance(3_600_000);
    const after = advances();
    expect(after).toBe(61);
    const before = 1 + 3_600_000 / POLL_MS;
    expect(before).toBe(301);
    expect(after).toBeLessThan(before / 4);
    scheduler.stop();
  });

  it('stop() ends the advances: no wake or fallback runs afterwards', async () => {
    const { scheduler, advance, settle } = startWithFakeClock();
    await settle();
    scheduler.stop();
    notifyAutoRunWake('queue_changed');
    await advance(FALLBACK_TICK_MS * 3);
    expect(advances()).toBe(1);
  });
});
