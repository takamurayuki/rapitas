/**
 * session-cost-sweep.resume.test
 *
 * Re-review4 (two P2s of the background sweep):
 * 1. Each boot restarted the sweep at id 0, so boots that kept ending before
 *    it finished never reached the higher ids. The position must survive the
 *    restart and wrap at the end, so every session is reached.
 * 2. Stopping only raised a flag: a repair whose read was in flight went on
 *    to recompute after the shutdown drain had returned (6 more DB calls in
 *    the review's mock). The drain must wait for the running stage, and once
 *    stopped the sweep must not issue another DB call.
 * Uses a structural fake DB that counts every call and can hold one.
 */
import { afterEach, describe, expect, test, afterAll, beforeAll } from 'bun:test';
import { sweepAllSessionTotals, startBackgroundSessionSweep } from './session-cost-sweep';
import { createMemorySweepCursorStore } from './session-cost-sweep-cursor';
import { drainSessionRecomputesForShutdown } from './session-cost-recovery';
import { flushPendingSessionRecomputes } from './session-cost-totals';
import {
  asSweepDb,
  fakeDb,
  FAST,
  GOOD,
  STALE,
  tick,
  until,
  type Fake,
  type Kind,
} from './session-cost-sweep.test-helpers';

// The sweep's timers are unref'd; without a ref'd one, bun on Windows never
// wakes for them and the whole file hangs.
let keepAlive: ReturnType<typeof setInterval>;
beforeAll(() => {
  keepAlive = setInterval(() => {}, 50);
});
afterAll(() => clearInterval(keepAlive));

afterEach(async () => {
  await drainSessionRecomputesForShutdown({ timeoutMs: 200 });
  await flushPendingSessionRecomputes();
});

describe('sweep position across restarts (re-review4 P2-1)', () => {
  test('starts after the persisted cursor, wraps to the start and resets it when done', async () => {
    const f = fakeDb(6);
    const cursorStore = createMemorySweepCursorStore(3);
    const res = await sweepAllSessionTotals(asSweepDb(f), { ...FAST, cursorStore });
    expect(f.state.reads).toEqual([4, 5, 6, 1, 2, 3]);
    expect(res).toMatchObject({ checked: 6, repaired: 6, completed: true });
    expect(cursorStore.read()).toBe(0);
    for (const s of f.stored.values()) expect(s).toEqual(GOOD);
  });

  /** One short boot: stopped when it reaches its (perBoot+1)-th session. */
  const shortBoot = async (
    f: Fake,
    cursorStore: ReturnType<typeof createMemorySweepCursorStore>,
    perBoot: number,
  ) => {
    const ac = new AbortController();
    let seen = 0;
    f.state.reads = [];
    f.state.beforeRead = () => {
      if (++seen > perBoot) ac.abort();
    };
    const res = await sweepAllSessionTotals(asSweepDb(f), {
      ...FAST,
      cursorStore,
      signal: ac.signal,
    });
    return { res, done: f.state.reads.slice(0, perBoot) };
  };

  test('boots that each end early still move on and reach every session', async () => {
    const f = fakeDb(6);
    const cursorStore = createMemorySweepCursorStore();
    const boots: number[][] = [];
    for (let i = 0; i < 3; i++) {
      const { res, done } = await shortBoot(f, cursorStore, 2);
      expect(res.completed).toBe(false);
      boots.push(done);
    }
    expect(boots).toEqual([
      [1, 2],
      [3, 4],
      [5, 6],
    ]);
    for (const s of f.stored.values()) expect(s).toEqual(GOOD);
  });

  test('a short boot near the end wraps to the start and the next one continues from there', async () => {
    const f = fakeDb(6);
    const cursorStore = createMemorySweepCursorStore(5);
    const boots: number[][] = [];
    for (let i = 0; i < 3; i++) boots.push((await shortBoot(f, cursorStore, 2)).done);
    expect(boots).toEqual([
      [6, 1],
      [2, 3],
      [4, 5],
    ]);
    for (const s of f.stored.values()) expect(s).toEqual(GOOD);
  });
});

// NOTE: Each session's read scans AgentExecution by claudeSessionId (no index,
// ~1.1 s on a 1.1 GB DB). Starting a fresh lap on every boot held one core for
// about an hour after each restart (2026-12-07). A finished lap is enough for a day.
describe('a finished lap is not repeated on every boot', () => {
  const DAY = 24 * 60 * 60_000;
  const CASES: Array<[string, number, number | undefined, number]> = [
    // [name, start cursor, finished this long ago (undefined = never), sessions read]
    ['never finished: runs the whole lap', 0, undefined, 6],
    ['finished an hour ago: reads nothing', 0, 60 * 60_000, 0],
    ['finished just under a day ago: reads nothing', 0, DAY - 1, 0],
    ['finished a day ago: runs again', 0, DAY, 6],
    ['a lap in progress always continues', 3, 60 * 60_000, 6],
  ];
  for (const [name, start, ago, reads] of CASES) {
    test(name, async () => {
      const now = 10 * DAY;
      const f = fakeDb(6);
      const cursorStore = createMemorySweepCursorStore(start);
      if (ago !== undefined) cursorStore.markCompleted(now - ago);
      const res = await sweepAllSessionTotals(asSweepDb(f), {
        ...FAST,
        cursorStore,
        now: () => now,
      });
      expect(f.state.reads).toHaveLength(reads);
      expect(res.completed).toBe(true);
      if (reads > 0) expect(cursorStore.completedAt()).toBe(now);
    });
  }
});

describe('stopping a running sweep (re-review4 P2-2)', () => {
  /** The review's repro: hold a stage of session 1, run the drain, then release it. */
  const startHeld = async (kind: Kind) => {
    const f = fakeDb(2);
    f.state.hold = { kind, id: 1 };
    const handle = startBackgroundSessionSweep(asSweepDb(f), {
      ...FAST,
      delayMs: 0,
      cursorStore: createMemorySweepCursorStore(),
    });
    await until(() => f.state.held);
    return { f, handle };
  };

  test('the drain waits for a held read; no DB call happens after it returns', async () => {
    const { f, handle } = await startHeld('read');
    let released = false;
    setTimeout(() => {
      released = true;
      f.state.release();
    }, 30);
    await drainSessionRecomputesForShutdown({ timeoutMs: 2_000 });
    expect(released).toBe(true);
    const callsAtDrainEnd = f.state.calls;
    expect((await handle.done).completed).toBe(false);
    await tick();
    expect(f.state.calls).toBe(callsAtDrainEnd);
    // Stopped after its read: neither written nor re-read.
    expect(f.stored.get(1)).toEqual(STALE);
    expect(f.state.reads).toEqual([1]);
  });

  test('a read released after the drain timed out issues no further DB call', async () => {
    const { f, handle } = await startHeld('read');
    await drainSessionRecomputesForShutdown({ timeoutMs: 30 });
    const callsAtDrainEnd = f.state.calls;
    f.state.release();
    await handle.done;
    await tick();
    expect(f.state.calls).toBe(callsAtDrainEnd);
    expect(f.stored.get(1)).toEqual(STALE);
  });

  test('a stop during the last comparison read skips the recompute', async () => {
    const { f, handle } = await startHeld('lastRead');
    await drainSessionRecomputesForShutdown({ timeoutMs: 30 });
    const callsAtDrainEnd = f.state.calls;
    f.state.release();
    await handle.done;
    await tick();
    expect(f.state.calls).toBe(callsAtDrainEnd);
    expect(f.stored.get(1)).toEqual(STALE);
  });

  test('the drain waits for a recompute already writing, and the sweep stops after it', async () => {
    const { f, handle } = await startHeld('write');
    let released = false;
    setTimeout(() => {
      released = true;
      f.state.release();
    }, 30);
    await drainSessionRecomputesForShutdown({ timeoutMs: 2_000 });
    expect(released).toBe(true);
    const callsAtDrainEnd = f.state.calls;
    await handle.done;
    await tick();
    expect(f.state.calls).toBe(callsAtDrainEnd);
    // The write in flight was finished and verified; session 2 was never read.
    expect(f.stored.get(1)).toEqual(GOOD);
    expect(f.state.reads).not.toContain(2);
  });
});
