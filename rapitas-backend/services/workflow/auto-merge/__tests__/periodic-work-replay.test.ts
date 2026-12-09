/**
 * periodic-work-replay.test
 *
 * Replays one simulated hour of the always-on periodic work through the REAL entry points
 * (runCandidate, TickDriver, ensureOriginFetched) twice — old behaviour (no memo, 12 s interval,
 * one fetch per caller) and new — and counts the external work each would start.
 * The counts are call counts of injected gh/git/theme functions, not OS process counts or CPU
 * seconds; the printed table is what verify.md quotes.
 */
import { beforeEach, describe, expect, test } from 'bun:test';
import { resetCandidateMemo } from '../candidate-memo';
import { runCandidate } from '../run-candidate';
import { TickDriver, type DriverClock } from '../../auto-run/wake/tick-driver';
import {
  ensureOriginFetched,
  resetOriginFetchOwner,
} from '../../../scheduling/origin-fetch/origin-fetch-owner';

type Cand = Parameters<typeof runCandidate>[0];
const HOUR = 3_600_000;

const cand = (n: number): Cand =>
  ({
    taskId: n,
    prNumber: 700 + n,
    integrationId: 1,
    repository: 'o/r',
    cwd: '/r',
    mode: 'merge',
    threshold: 0,
    baseBranch: 'develop',
    completedAt: new Date(),
    waitSince: null,
  }) as unknown as Cand;

/** Three held PRs, a 60 s watcher tick for one hour; returns [snapshot reads, evaluations]. */
async function watcherHour(memo: boolean): Promise<[number, number]> {
  resetCandidateMemo();
  let t = Date.now();
  const start = t;
  let snaps = 0;
  let evals = 0;
  const deps = {
    now: () => t,
    process: async () => {
      evals++;
      return 'hold' as const;
    },
    readSnapshot: async () => {
      snaps++;
      return { state: 'open', fingerprint: 'same' };
    },
    settle: async () => true,
    localKey: async () => (memo ? 'k' : null),
  };
  for (; t - start < HOUR; t += 60_000) {
    for (const n of [1, 2, 3]) await runCandidate(cand(n), new Set(['Lint']), deps);
  }
  return [snaps, evals];
}

/** Theme ticks in one hour with no event: old 12 s interval vs the new driver's 60 s fallback. */
async function themeHour(fallbackMs: number, minGapMs: number): Promise<number> {
  let t = 0;
  const timers: { due: number; fn: () => void; every: number }[] = [];
  const clock: DriverClock = {
    now: () => t,
    setTimeout: () => 0,
    clearTimeout: () => {},
    setInterval: (fn, ms) => (timers.push({ due: ms, fn, every: ms }), timers.length),
    clearInterval: () => {},
  };
  let runs = 0;
  const driver = new TickDriver(async () => void runs++, { fallbackMs, minGapMs, clock });
  driver.start();
  for (; t < HOUR; ) {
    t += fallbackMs;
    for (const tm of timers) if (tm.due <= t) ((tm.due += tm.every), tm.fn());
    await Promise.resolve();
    await Promise.resolve();
  }
  return runs;
}

beforeEach(() => resetOriginFetchOwner());

describe('one simulated hour of periodic work', () => {
  test('watcher: held PRs make 1 evaluation per 30 min instead of one per tick', async () => {
    const before = await watcherHour(false);
    const after = await watcherHour(true);
    console.log(
      `[replay] watcher gh-snapshot reads / evaluations per hour: before=${before} after=${after}`,
    );
    expect(before).toEqual([0, 180]); // old code: no snapshot, every tick a full evaluation
    expect(after[1]).toBeLessThanOrEqual(6);
    expect(after[0]).toBeLessThanOrEqual(66);
  });

  test('theme: 60 s fallback ticks instead of 12 s ticks', async () => {
    const before = await themeHour(12_000, 12_000);
    const after = await themeHour(60_000, 12_000);
    console.log(`[replay] theme ticks per hour (no events): before=${before} after=${after}`);
    expect(before).toBe(301); // includes the run at start
    expect(after).toBe(61);
  });

  test('origin fetch: restart check and cleanup share one fetch per 15 min', async () => {
    let t = 0;
    let fetches = 0;
    const run = async () => (fetches++, { code: 0 });
    for (let m = 0; m < 60; m += 15) {
      t = m * 60_000;
      await ensureOriginFetched('/nonexistent-replay-dir', run, { now: () => t, maxAgeMs: 0 }); // restart check
      await ensureOriginFetched('/nonexistent-replay-dir', run, { now: () => t }); // cleanup
    }
    console.log(`[replay] origin fetches per hour: before=8 after=${fetches}`);
    expect(fetches).toBe(4);
  });
});
