/**
 * keyed-retry-queue.entry.test
 *
 * The queue's default bounds only matter if they reach its three production
 * users; each is driven here through its own public entry point, on a manual
 * clock, against fakes that never open a database.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { installFakeClock, settle, type FakeClock } from './keyed-retry-queue.test-helpers';
import {
  flushPendingSessionRecomputes,
  pendingSessionRecomputeCount,
  scheduleSessionRecompute,
} from './session-cost-totals';
import {
  flushPendingRecoveryRuns,
  recoverSessionTotals,
  type SessionRecoveryDb,
} from './session-cost-recovery';
import {
  flushUnfinishedSettlements,
  settleUnfinishedExecution,
} from './orchestrator/unfinished-execution-settlement';
import { asSweepDb, fakeDb } from './session-cost-sweep.test-helpers';

let clock: FakeClock;
beforeEach(() => {
  clock = installFakeClock();
});
afterEach(() => clock.restore());

describe('the retry queue bounds at its production entry points', () => {
  test('the shared recompute queue accepts past 100 and runs at most 20', async () => {
    const f = fakeDb(0);
    const real = f.db.agentExecution.findMany;
    let started = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    f.db.agentExecution.findMany = async (args) => {
      started++;
      await gate;
      return real(args);
    };
    for (let id = 1; id <= 101; id++) scheduleSessionRecompute(asSweepDb(f), id);
    await clock.advanceTo(60_000);
    expect(pendingSessionRecomputeCount()).toBe(101);
    expect(started).toBe(20);
    release();
    await settle();
    await flushPendingSessionRecomputes();
    expect(pendingSessionRecomputeCount()).toBe(0);
  });

  test('the shutdown drain flush never reads more than 20 sessions at once', async () => {
    const f = fakeDb(0);
    const real = f.db.agentExecution.findMany;
    let running = 0;
    let peak = 0;
    const releases: Array<() => void> = [];
    let hold = true;
    f.db.agentExecution.findMany = async (args) => {
      peak = Math.max(peak, ++running);
      if (hold) await new Promise<void>((resolve) => releases.push(resolve));
      running--;
      return real(args);
    };
    for (let id = 1; id <= 45; id++) scheduleSessionRecompute(asSweepDb(f), id);
    await clock.advanceTo(50); // 20 timer runs in flight
    const flushed = flushPendingSessionRecomputes();
    await settle();
    expect(peak).toBe(20);
    hold = false;
    releases.splice(0).forEach((release) => release());
    await flushed;
    expect(peak).toBe(20);
    expect(pendingSessionRecomputeCount()).toBe(0);
  });

  test('a failing window recovery rests after ten reruns', async () => {
    let broken = true;
    let reads = 0;
    const db = {
      agentSession: {
        async findFirst() {
          reads++;
          if (broken) throw new Error('db down');
          return null;
        },
        async findMany() {
          return [];
        },
      },
    } as unknown as Parameters<typeof recoverSessionTotals>[0] & SessionRecoveryDb;
    await recoverSessionTotals(db, { bootTime: new Date() });
    // Ten reruns end at 303 s; the next one waits out the 5 min rest plus 60 s.
    await clock.advanceTo(662_999);
    expect(reads).toBe(11);
    await clock.advanceTo(663_000);
    expect(reads).toBe(12);
    broken = false;
    await flushPendingRecoveryRuns();
  });

  test('a failing settlement rests after ten retries', async () => {
    let broken = true;
    let writes = 0;
    const ctx = {
      isShuttingDown: false,
      prisma: {
        agentExecution: {
          async updateMany() {
            writes++;
            if (broken) throw new Error('db down');
            return { count: 1 };
          },
        },
      },
    } as unknown as Parameters<typeof settleUnfinishedExecution>[0];
    await settleUnfinishedExecution(ctx, 424242, new Error('boom'));
    // Ten retries end at 362 s; the next one waits out the rest plus 60 s.
    await clock.advanceTo(721_999);
    expect(writes).toBe(11);
    await clock.advanceTo(722_000);
    expect(writes).toBe(12);
    broken = false;
    await flushUnfinishedSettlements();
  });
});
