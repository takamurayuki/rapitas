/**
 * tick-reentry-guard.test
 *
 * One tick at a time however long it runs, with a warning every five minutes
 * while it is unfinished. The clock is injected.
 */
import { describe, expect, it, mock } from 'bun:test';
import { createTickGuard, STALE_TICK_MS } from './tick-reentry-guard';

/** A tick that stays running until the test ends it. */
function controlledTicks() {
  const ends: Array<{ resolve: () => void; reject: (error: Error) => void }> = [];
  const run = mock(
    () =>
      new Promise<void>((resolve, reject) => {
        ends.push({ resolve, reject });
      }),
  );
  return { run, ends };
}

function guardWithClock() {
  const { run, ends } = controlledTicks();
  const clock = { at: 0 };
  const warn = mock((_entry: { runningMs: number }, _message: string) => {});
  const guard = createTickGuard(run, { now: () => clock.at, warn });
  return { guard, run, ends, clock, warn };
}

describe('createTickGuard', () => {
  it('skips while a tick is running and runs again once it finished', async () => {
    const { guard, run, ends } = guardWithClock();
    const first = guard();
    expect(await guard()).toBe(false);
    ends[0].resolve();
    expect(await first).toBe(true);
    const next = guard();
    ends[1].resolve();
    expect(await next).toBe(true);
    expect(run).toHaveBeenCalledTimes(2);
  });

  // The three ways abandoning a long tick would bring overlap back: it resumes
  // beside its successor, quick successors keep running around it, and one more
  // unfinished tick piles up every five minutes.
  it('does not start another tick past five minutes', async () => {
    expect(STALE_TICK_MS).toBe(5 * 60 * 1000);
    const { guard, run, ends, clock } = guardWithClock();
    const long = guard();
    for (let periods = 1; periods <= 12; periods += 1) {
      clock.at = periods * STALE_TICK_MS + 1;
      void guard();
    }
    expect(run).toHaveBeenCalledTimes(1);
    expect(await guard()).toBe(false);
    ends[0].resolve();
    expect(await long).toBe(true);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('keeps tracking the unfinished tick after warning', async () => {
    const { guard, run, clock, warn } = guardWithClock();
    void guard();
    clock.at = STALE_TICK_MS + 1;
    void guard();
    expect(warn).toHaveBeenCalledTimes(1);
    for (const later of [1, 12_000, 24_000]) {
      clock.at = STALE_TICK_MS + 1 + later;
      void guard();
    }
    expect(run).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('warns once per five minutes while the tick is unfinished', () => {
    const { guard, clock, warn } = guardWithClock();
    void guard();
    const warningsAt = (at: number) => {
      clock.at = at;
      void guard();
      return warn.mock.calls.length;
    };
    for (const periods of [1, 2, 3]) {
      expect(warningsAt(periods * STALE_TICK_MS)).toBe(periods - 1);
      expect(warningsAt(periods * STALE_TICK_MS + 1)).toBe(periods);
      expect(warningsAt(periods * STALE_TICK_MS + 1)).toBe(periods);
    }
    expect(warn.mock.calls.map(([entry]) => entry.runningMs)).toEqual(
      [1, 2, 3].map((periods) => periods * STALE_TICK_MS + 1),
    );
    expect(warn.mock.calls[0][1]).toContain('still running');
  });

  it('does not replay missed warnings', () => {
    const { guard, clock, warn } = guardWithClock();
    void guard();
    const minutes = 60 * 1000;
    clock.at = 16 * minutes;
    void guard();
    void guard();
    expect(warn).toHaveBeenCalledTimes(1);
    clock.at = 20 * minutes;
    void guard();
    expect(warn).toHaveBeenCalledTimes(1);
    clock.at = 20 * minutes + 1;
    void guard();
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it('starts the next tick once the long one finishes', async () => {
    const { guard, run, ends, clock, warn } = guardWithClock();
    const long = guard();
    clock.at = 2 * STALE_TICK_MS + 1;
    void guard();
    expect(run).toHaveBeenCalledTimes(1);
    ends[0].resolve();
    await long;

    const next = guard();
    expect(run).toHaveBeenCalledTimes(2);
    // The new tick is timed from its own start, not the long one's.
    clock.at += STALE_TICK_MS;
    expect(await guard()).toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);
    ends[1].resolve();
    expect(await next).toBe(true);
  });

  it('releases the guard when the tick rejects', async () => {
    const { guard, run, ends } = guardWithClock();
    const failing = guard();
    ends[0].reject(new Error('tick failed'));
    await expect(failing).rejects.toThrow('tick failed');
    const next = guard();
    ends[1].resolve();
    expect(await next).toBe(true);
    expect(run).toHaveBeenCalledTimes(2);
  });
});
