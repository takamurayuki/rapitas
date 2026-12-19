/**
 * recheck-gate.planning-active.test
 *
 * Task 2052: the implementer re-check of a pair where one side was admitted
 * next to a still-researching task. The gate marks the researching side, so the
 * side that plans later compares itself and waits.
 *
 * Run on its own: bun's mock.module is process-global.
 */
import { describe, test, expect, mock, beforeEach } from 'bun:test';

mock.module('../../../../../../config/logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }),
}));
mock.module('../../../../../observability', () => ({ logCycleEvent: () => {} }));

const { guardParallelRecheck } = await import('../recheck-gate');
const { isParallelRecheckHeld, resetRecheckHoldState } = await import('../recheck-state');
const { newWorld, runningSet, mark, plan, gateDeps, fakePrisma, rowsOf, IMPLEMENTER, THEME1 } =
  await import('./recheck-fake.test-support');

const A = 10;
const B = 20;
const SHARED = 'rapitas-backend/services/alpha/a.ts';
let w: ReturnType<typeof newWorld>;

const gate = (taskId: number, deps = gateDeps(w)) =>
  guardParallelRecheck(taskId, IMPLEMENTER, THEME1, 'plan_approved' as never, 'standard', deps);
const pendingOf = (taskId: number) => rowsOf(w, taskId, 'parallel_recheck_pending');
const heldReasons = (taskId: number) =>
  rowsOf(w, taskId, 'parallel_recheck_held').map((r) => JSON.parse(r.metadata).reason);
/** A pending mark written because the task was still researching. */
function planningMark(taskId: number, at: number): void {
  mark(w, taskId, at);
  w.transitions.at(-1)!.metadata = JSON.stringify({ reason: 'planning_active' });
}

beforeEach(() => {
  resetRecheckHoldState();
  w = newWorld();
  w.tasks[A] = { workflowStatus: 'research_done' };
  w.plans[B] = plan(SHARED);
  w.sets[1] = runningSet(A, B);
});

describe('the gate marks the researching side', () => {
  test('gate marks exempted opponent', async () => {
    mark(w, B, 5_000);
    expect(await gate(B)).toEqual({ done: false });
    expect(pendingOf(A)).toHaveLength(1);
    expect(JSON.parse(pendingOf(A)[0]!.metadata)).toMatchObject({ reason: 'planning_active' });
  });

  test('the side that plans later waits on the side that started first', async () => {
    mark(w, B, 5_000);
    await gate(B);
    w.tasks[A] = { workflowStatus: 'plan_approved' };
    w.plans[A] = plan(SHARED);
    expect(await gate(A)).toMatchObject({ done: true });
    expect(heldReasons(A)).toEqual(['file_overlap']);
  });

  test('existing mark is not rewritten', async () => {
    mark(w, A, 1_000);
    mark(w, B, 5_000);
    expect(await gate(B)).toEqual({ done: false });
    expect(pendingOf(A)).toHaveLength(1);
  });

  test('an older mark on the opponent still holds the later candidate on overlap', async () => {
    mark(w, A, 1_000);
    mark(w, B, 5_000);
    w.plans[A] = plan(SHARED);
    expect(await gate(B)).toMatchObject({ done: true });
    expect(heldReasons(B)).toEqual(['file_overlap']);
  });

  test('mark failure at gate holds', async () => {
    mark(w, B, 5_000);
    const prisma = fakePrisma(w);
    const create = prisma.workflowTransition.create;
    prisma.workflowTransition.create = async (a) => {
      if (a.data.cause === 'parallel_recheck_pending') throw new Error('db down');
      return create(a);
    };
    const r = await gate(B, { ...gateDeps(w), getPrisma: async () => prisma });
    expect(r).toMatchObject({ done: true });
    expect(heldReasons(B)).toEqual(['judge_failed']);
    expect(isParallelRecheckHeld(B)).toBe(false);
  });
});

describe('a planning_active mark without planned files', () => {
  beforeEach(() => {
    planningMark(A, 5_000);
  });

  test.each([
    ['holds no slot', () => runningSet(null)],
    ['is alone in the running set', () => runningSet(A)],
  ])('no files, no opponent (%s)', async (_name, set) => {
    w.sets[1] = set();
    expect(await gate(A)).toEqual({ done: false });
    expect(rowsOf(w, A, 'parallel_recheck_passed')).toHaveLength(1);
  });

  test('no files, one opponent', async () => {
    expect(await gate(A)).toMatchObject({ done: true });
    expect(heldReasons(A)).toEqual(['candidate_files_missing']);
  });

  test('an ordinary mark without a slot is still held as not_enrolled', async () => {
    w.transitions.at(-1)!.metadata = '{broken';
    w.sets[1] = runningSet(null);
    expect(await gate(A)).toMatchObject({ done: true });
    expect(heldReasons(A)).toEqual(['not_enrolled']);
  });
});

describe('a planning_active mark is consumed by a manual run', () => {
  const manual = (deferConsume: boolean) =>
    guardParallelRecheck(
      A,
      IMPLEMENTER,
      THEME1,
      'plan_approved' as never,
      'standard',
      gateDeps(w),
      { requireEnrollment: false, loadRunningTaskIds: async () => [], deferConsume },
    );
  beforeEach(() => {
    planningMark(A, 5_000);
    w.sets[1] = runningSet(null);
  });

  test('a manual run with nothing running consumes the mark', async () => {
    expect(await manual(false)).toEqual({ done: false });
    expect(rowsOf(w, A, 'parallel_recheck_passed')).toHaveLength(1);
  });

  test('a deferred manual run hands the consumer to the caller', async () => {
    const outcome = await manual(true);
    expect(rowsOf(w, A, 'parallel_recheck_passed')).toHaveLength(0);
    if (!outcome.done) await outcome.consume?.();
    expect(rowsOf(w, A, 'parallel_recheck_passed')).toHaveLength(1);
  });

  test('a later unmarked companion still compares itself with the manually run task', async () => {
    await manual(false);
    w.tasks[A] = { workflowStatus: 'in_progress' };
    w.sets[1] = runningSet(A, B);
    const prisma = fakePrisma(w);
    const findTask = prisma.task.findUnique;
    const enrolled = {
      ...prisma,
      task: {
        ...prisma.task,
        findUnique: async (a: { where: { id: number } }) => ({
          ...(await findTask(a)),
          themeId: 1,
        }),
      },
      themeAutoRun: {
        findFirst: async () => ({
          enabled: true,
          currentTaskId: A,
          companionTasksJson: JSON.stringify([{ taskId: B, since: 1 }]),
        }),
      },
    };
    expect(await gate(B, { ...gateDeps(w), getPrisma: async () => enrolled })).toMatchObject({
      done: true,
    });
    expect(heldReasons(B)).toEqual(['active_plan_missing']);
  });
});

describe('a planning_active mark and an unreadable peer list', () => {
  const unreadable = () => ({
    ...gateDeps(w),
    loadPeers: async () => {
      throw new Error('db down');
    },
  });
  beforeEach(() => {
    planningMark(A, 5_000);
    w.sets[1] = runningSet(A);
  });

  test.each([
    ['no planned files', null],
    ['planned files', plan(SHARED)],
  ])('holds and keeps the mark (%s)', async (_name, planned) => {
    w.plans[A] = planned;
    expect(await gate(A, unreadable())).toMatchObject({ done: true });
    expect(heldReasons(A)).toEqual(['peers_unreadable']);
    expect(rowsOf(w, A, 'parallel_recheck_passed')).toHaveLength(0);
    expect(isParallelRecheckHeld(A)).toBe(false);
  });
});
