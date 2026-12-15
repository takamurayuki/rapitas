/**
 * session-cost-sweep.throttle.test
 *
 * The sweep must not pile up deferred repairs while the DB keeps failing:
 * with the retry queue at its cap it registers nothing more, holds the
 * cursor, sleeps with a growing delay and picks the same session up again
 * (the 07:13-07:18 retry storm). Fake DB; the sleep is injected.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import {
  repairSessionIfStale,
  sweepAllSessionTotals,
  stopBackgroundSessionSweep,
} from './session-cost-sweep';
import { throttleDelayMs } from './session-cost-sweep-throttle';
import { createMemorySweepCursorStore } from './session-cost-sweep-cursor';
import { recoverSessionTotals, runBootRecovery } from './session-cost-recovery';
import {
  flushPendingSessionRecomputes,
  pendingSessionRecomputeCount,
  scheduleSessionRecompute,
} from './session-cost-totals';
import { asSweepDb, fakeDb, GOOD, STALE, tick, type Fake } from './session-cost-sweep.test-helpers';

// The sweep's own timers are unref'd; keep the loop alive so they still fire
// when nothing else is pending (bun on Windows otherwise never wakes).
let keepAlive: ReturnType<typeof setInterval>;
beforeAll(() => {
  keepAlive = setInterval(() => {}, 50);
});
afterAll(() => clearInterval(keepAlive));

/** Fakes whose reads fail until healed, so the shared queue can be emptied afterwards. */
const broken: Array<() => void> = [];
function failingDb(n: number): Fake {
  const f = fakeDb(n);
  const real = f.db.agentExecution.findMany;
  let failing = true;
  broken.push(() => (failing = false));
  f.db.agentExecution.findMany = async (args) => {
    const rows = await real(args);
    if (failing) throw new Error('db down');
    return rows;
  };
  return f;
}
const heal = async () => {
  broken.splice(0).forEach((h) => h());
  await flushPendingSessionRecomputes();
};
/** Occupy the shared queue with `n` sessions that keep failing. */
const fillQueue = (n: number) => {
  const other = failingDb(0);
  for (let i = 0; i < n; i++) scheduleSessionRecompute(asSweepDb(other), 10_000 + i);
};

afterEach(async () => {
  await stopBackgroundSessionSweep();
  await heal();
  expect(pendingSessionRecomputeCount()).toBe(0);
});

const base = (extra: object = {}) => ({
  batchSize: 2,
  pauseMs: 2_000,
  retryBaseMs: 1,
  cursorStore: createMemorySweepCursorStore(),
  ...extra,
});

/** Run a sweep until its `count`th sleep, and return every delay it asked for. */
async function sweepUntilSleep(f: Fake, count: number, extra: object = {}) {
  const ac = new AbortController();
  const sleeps: number[] = [];
  const result = await sweepAllSessionTotals(
    asSweepDb(f),
    base({
      signal: ac.signal,
      sleep: async (ms: number) => {
        sleeps.push(ms);
        if (sleeps.length >= count) ac.abort();
      },
      ...extra,
    }),
  );
  return { result, sleeps };
}

describe('throttleDelayMs', () => {
  test.each([
    [0, 2_000],
    [1, 4_000],
    [4, 32_000],
    [5, 60_000],
    [30, 60_000],
  ])('hit %i -> %i ms', (n, want) => {
    expect(throttleDelayMs(n, 2_000)).toBe(want);
  });
});

describe('sweepAllSessionTotals gate', () => {
  test('completes a lap with no sessions', async () => {
    const res = await sweepAllSessionTotals(asSweepDb(fakeDb(0)), base({ sleep: async () => {} }));
    expect(res).toEqual({ checked: 0, repaired: 0, deferred: 0, completed: true });
  });

  test('processes below the cap', async () => {
    const { result, sleeps } = await sweepUntilSleep(fakeDb(3), 99, {
      maxPending: 5,
      pendingCount: () => 4,
    });
    expect(result).toMatchObject({ checked: 3, completed: true });
    expect(sleeps.every((ms) => ms === 2_000)).toBe(true);
  });

  test('holds at the cap without advancing the cursor', async () => {
    const f = fakeDb(3);
    const store = createMemorySweepCursorStore();
    const { result } = await sweepUntilSleep(f, 3, {
      cursorStore: store,
      maxPending: 2,
      pendingCount: () => 2,
    });
    expect(result.checked).toBe(0);
    expect(store.read()).toBe(0);
    expect(f.state.reads).toEqual([]);
  });

  test('does not register past the cap when another path fills it mid-read', async () => {
    const f = failingDb(2);
    const store = createMemorySweepCursorStore();
    f.state.beforeRead = (id) => {
      if (id === 1) fillQueue(1);
    };
    const { result } = await sweepUntilSleep(f, 1, { cursorStore: store, maxPending: 1 });
    expect(pendingSessionRecomputeCount()).toBe(1);
    expect(result).toMatchObject({ checked: 0, deferred: 0 });
    expect(store.read()).toBe(0);
  });

  test('holds before recompute when the queue fills mid-read', async () => {
    const f = fakeDb(2);
    const store = createMemorySweepCursorStore();
    f.state.beforeRead = (id) => {
      if (id === 1) fillQueue(1);
    };
    const { result } = await sweepUntilSleep(f, 1, { cursorStore: store, maxPending: 1 });
    expect(result.checked).toBe(0);
    expect(f.stored.get(1)).toEqual(STALE);
    expect(store.read()).toBe(0);
  });

  test('a failed recompute is not registered twice', async () => {
    const f = fakeDb(1);
    const write = f.db.agentSession.updateMany;
    let failing = true;
    broken.push(() => (failing = false));
    f.db.agentSession.updateMany = async (args) => {
      if (failing) throw new Error('write failed');
      return write(args);
    };
    let asked = 0;
    const outcome = await repairSessionIfStale(
      asSweepDb(f),
      { id: 1, totalCostUsd: STALE.cost, totalTokensUsed: STALE.tokens },
      undefined,
      () => asked++ === 0,
    );
    expect(outcome).toBe('deferred');
    expect(asked).toBe(1);
    expect(pendingSessionRecomputeCount()).toBe(1);
  });

  test('never exceeds maxPending over five laps', async () => {
    const f = failingDb(30);
    const store = createMemorySweepCursorStore();
    for (let lap = 0; lap < 5; lap++) {
      await sweepUntilSleep(f, 4, { cursorStore: store, maxPending: 5 });
      expect(pendingSessionRecomputeCount()).toBe(5);
      expect(store.read()).toBe(5);
    }
  });

  test('picks up the held session on the next lap', async () => {
    const f = failingDb(8);
    const store = createMemorySweepCursorStore();
    await sweepUntilSleep(f, 4, { cursorStore: store, maxPending: 5 });
    await heal();
    f.state.reads.length = 0;
    const { result } = await sweepUntilSleep(f, 99, { cursorStore: store, maxPending: 5 });
    expect(f.state.reads[0]).toBe(6);
    expect(result.completed).toBe(true);
    for (let id = 1; id <= 8; id++) expect(f.stored.get(id)).toEqual(GOOD);
  });

  test('backs off to the 60s ceiling', async () => {
    const { sleeps } = await sweepUntilSleep(fakeDb(1), 9, {
      maxPending: 1,
      pendingCount: () => 1,
    });
    expect(sleeps).toEqual([2, 4, 8, 16, 32, 60, 60, 60, 60].map((s) => s * 1_000));
  });

  test('backs off while sessions keep being held after their read', async () => {
    let asked = 0;
    const { sleeps } = await sweepUntilSleep(fakeDb(1), 3, {
      maxPending: 1,
      // Free before the read, full again by the time it returns.
      pendingCount: () => asked++ % 2,
    });
    expect(sleeps).toEqual([2_000, 4_000, 8_000]);
  });

  test('restarts the backoff after the queue drains', async () => {
    const f = fakeDb(2);
    f.stored.set(1, { ...GOOD });
    let full = 1;
    // Session 1 passes once the queue drains; it is full again right after.
    f.state.beforeRead = () => (full = 1);
    const ac = new AbortController();
    const delays: number[] = [];
    await sweepAllSessionTotals(
      asSweepDb(f),
      base({
        signal: ac.signal,
        maxPending: 1,
        pendingCount: () => full,
        sleep: async (ms: number) => {
          delays.push(ms);
          if (delays.length === 2) full = 0;
          if (delays.length === 3) ac.abort();
        },
      }),
    );
    expect(delays).toEqual([2_000, 4_000, 2_000]);
  });

  test('abort during throttle ends the sweep', async () => {
    const { result } = await sweepUntilSleep(fakeDb(3), 1, {
      maxPending: 1,
      pendingCount: () => 9,
    });
    expect(result).toMatchObject({ checked: 0, completed: false });
  });
});

/** The fake plus the two reads the window recovery makes. */
function bootDb(f: Fake) {
  const page = f.db.agentSession.findMany;
  const session = {
    ...f.db.agentSession,
    findFirst: async () => ({ updatedAt: new Date(0) }),
    findMany: async (args: Parameters<typeof page>[0] & { where: object }) =>
      'updatedAt' in args.where
        ? [{ id: 1, totalCostUsd: STALE.cost, totalTokensUsed: STALE.tokens }]
        : page(args),
  };
  return { ...f.db, agentSession: session } as unknown as Parameters<typeof runBootRecovery>[0];
}

describe('boot entry points', () => {
  test('boot recovery starts a sweep that holds at the cap', async () => {
    fillQueue(100);
    const f = fakeDb(3);
    const db = bootDb(f);
    // No session written before boot: only the background sweep reads.
    db.agentSession.findFirst = async () => null;
    const cursorStore = createMemorySweepCursorStore();
    const { sweep } = await runBootRecovery(db, {
      bootTime: new Date(),
      sweep: { delayMs: 0, pauseMs: 1, cursorStore },
    });
    await tick(40);
    sweep.stop();
    expect((await sweep.done).checked).toBe(0);
    expect(f.state.reads).toEqual([]);
    expect(cursorStore.read()).toBe(0);
  });

  test('window recovery still defers past the cap', async () => {
    fillQueue(100);
    const res = await recoverSessionTotals(bootDb(failingDb(1)), { bootTime: new Date() });
    expect(res.checked).toBe(1);
    expect(pendingSessionRecomputeCount()).toBe(101);
  });
});
