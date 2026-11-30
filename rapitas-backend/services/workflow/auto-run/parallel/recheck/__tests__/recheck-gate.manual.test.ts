/**
 * recheck-gate.manual.test
 *
 * Task 1594: the options a manual execution passes to the re-check gate — no
 * enrolment requirement, the tasks running now as extra opponents, and a
 * deferred mark consumption. Without the options the gate is unchanged
 * (recheck-gate.not-enrolled.test.ts).
 *
 * Run on its own: bun's mock.module is process-global.
 */
import { describe, test, expect, mock, beforeEach } from 'bun:test';
import {
  newWorld,
  gateDeps,
  mark,
  plan,
  rowsOf,
  runningSet,
  IMPLEMENTER,
  THEME1,
  type World,
} from './recheck-fake.test-support';
import type { RecheckGateOptions } from '../recheck-gate';

mock.module('../../../../../../config/logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }),
}));
mock.module('../../../../../observability', () => ({ logCycleEvent: () => {} }));

const { guardParallelRecheck } = await import('../recheck-gate');
const { resetRecheckHoldState } = await import('../recheck-state');

const SHARED = 'rapitas-backend/services/alpha/a.ts';
const OTHER = 'rapitas-frontend/src/beta/b.tsx';
let w: World;

const run = (options: RecheckGateOptions = {}, task: typeof THEME1 | object = THEME1) =>
  guardParallelRecheck(
    20,
    IMPLEMENTER,
    task as never,
    'plan_approved' as never,
    'standard',
    gateDeps(w),
    { requireEnrollment: false, ...options },
  );
const passed = () => rowsOf(w, 20, 'parallel_recheck_passed');

beforeEach(() => {
  resetRecheckHoldState();
  w = newWorld();
  // The slot was released: nothing in theme 1, and 20 holds no slot.
  mark(w, 20, 5_000);
  w.plans[10] = plan(SHARED);
  w.plans[20] = plan(OTHER);
});

describe('no enrolment requirement', () => {
  test('no slot and no overlap → proceeds', async () => {
    w.sets[1] = runningSet(10);
    expect(await run()).toEqual({ done: false });
    expect(passed()).toHaveLength(1);
  });

  test('no slot but a collision → held with the opponent', async () => {
    w.sets[1] = runningSet(10);
    w.plans[20] = plan(SHARED);
    expect(await run()).toMatchObject({
      done: true,
      hold: { opponentTaskId: 10, reason: 'file_overlap', files: [SHARED] },
    });
  });

  test('themeId null → the running set is not read', async () => {
    expect(await run({}, { themeId: null, theme: null })).toEqual({ done: false });
    expect(w.setReads).toBe(0);
  });

  test('nothing running and no planned files → proceeds, mark kept', async () => {
    w.plans[20] = null;
    expect(await run()).toEqual({ done: false });
    expect(passed()).toHaveLength(0);
  });
});

describe('running tasks', () => {
  test('a running task is compared even when it queued after the candidate', async () => {
    w.sets[1] = runningSet(10);
    mark(w, 10, 9_000);
    w.plans[20] = plan(SHARED);
    // As a slot member only, the newer-marked task is not waited on.
    expect(await run({ deferConsume: true })).toMatchObject({ done: false });
    expect(await run({ loadRunningTaskIds: async () => [10] })).toMatchObject({
      done: true,
      hold: { opponentTaskId: 10 },
    });
  });

  test('the candidate itself is not an opponent', async () => {
    expect(await run({ loadRunningTaskIds: async () => [20] })).toEqual({ done: false });
  });

  test('an unreadable running list → held', async () => {
    const failing = async (): Promise<number[]> => {
      throw new Error('db down');
    };
    expect(await run({ loadRunningTaskIds: failing })).toMatchObject({
      done: true,
      hold: { reason: 'running_tasks_unreadable' },
    });
    expect(passed()).toHaveLength(0);
  });
});

describe('deferred consumption', () => {
  test('writes nothing until consume is called', async () => {
    const outcome = await run({ deferConsume: true });
    expect(passed()).toHaveLength(0);
    expect(outcome.done).toBe(false);
    if (!outcome.done) await outcome.consume?.();
    expect(passed()).toHaveLength(1);
  });
});
