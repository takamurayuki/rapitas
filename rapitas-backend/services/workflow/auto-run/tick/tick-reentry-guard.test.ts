/**
 * tick-reentry-guard.test
 *
 * One tick at a time, except past the stale limit, with an injected clock.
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

  it('allows a new tick only after the stale limit', async () => {
    expect(STALE_TICK_MS).toBe(5 * 60 * 1000);
    const { guard, run, ends, clock, warn } = guardWithClock();
    void guard();
    clock.at = STALE_TICK_MS;
    expect(await guard()).toBe(false);
    expect(warn).not.toHaveBeenCalled();

    clock.at = STALE_TICK_MS + 1;
    const second = guard();
    expect(run).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toEqual({ runningMs: STALE_TICK_MS + 1 });
    ends[1].resolve();
    expect(await second).toBe(true);
  });

  it('a stale tick finishing late does not release the newer one', async () => {
    const { guard, run, ends, clock } = guardWithClock();
    const stale = guard();
    clock.at = STALE_TICK_MS + 1;
    void guard();
    ends[0].resolve();
    await stale;
    expect(await guard()).toBe(false);
    expect(run).toHaveBeenCalledTimes(2);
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
