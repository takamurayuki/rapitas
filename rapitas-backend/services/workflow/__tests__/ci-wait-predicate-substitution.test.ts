/**
 * ci-wait-predicate-substitution.test
 *
 * Task 1571: all five detectors take their CI-wait answer from awaiting-ci-lookup. With the same
 * rows, swapping only that module's answer flips each detector's result.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';
import {
  db,
  resetFixture,
  seedAutoRun,
  seedHeldTask,
  seedItem,
  seedTask,
  OTHER_CAUSE,
} from './ci-wait-detectors.support';

let waiting = false;
/** The detector's answer for a failed read (task 1571: destructive ones must not act). */
let readFails = false;
const read = mock(async () => {
  if (readFails) throw new Error('db unavailable');
  return waiting;
});
// NOTE: every export of the module — Bun replaces it whole.
mock.module('../awaiting-ci-lookup', () => ({
  readTaskAwaitingCi: read,
  isTaskAwaitingCi: async () => waiting && !readFails,
  isQueueItemHandedBack: async () => false,
  isItemStillOwned: async () => true,
  listAwaitingCi: async () => (waiting ? [{ taskId: 1, title: 'A', cause: 'x', since: '' }] : []),
}));
const forceStop = mock(async () => {});
mock.module('../auto-run/auto-run-hang-backstop-stop', () => ({
  forceStopOverWallBudget: forceStop,
  requeueAndResetTenure: async () => {},
}));
mock.module('../auto-run/requeue-if-never-executed', () => ({
  requeueIfNeverExecuted: async () => false,
}));
const realTenure = await import('../auto-run/resume-tenure');
mock.module('../auto-run/resume-tenure', () => ({ ...realTenure, backendBootAt: () => 0 }));

const { releaseStaleActiveItems } = await import('../auto-run/auto-run-stall-guard');
const { applyTenureWall } = await import('../auto-run/auto-run-tenure-guard');
const { sweepStaleRunningItems } = await import('../workflow-reconciler-queue-stall');
const { requeueOrphanTasks } = await import('../workflow-reconciler-requeue');
const { detectZeroProgressWhileRunning, resetZeroProgressTracker } =
  await import('../workflow-reconciler-zero-progress');
const { resetNoSelectionTracker, NO_SELECTION_THRESHOLD_MS } =
  await import('../auto-run-no-selection-watch');
const { ZERO_PROGRESS_THRESHOLD_MS } = await import('../queue-stall-policy');
const { MAX_TASK_WALL_MS } = await import('../auto-run/auto-run-selection');

let themeId = 0;

beforeEach(async () => {
  themeId = await resetFixture();
  waiting = false;
  readFails = false;
  forceStop.mockClear();
  resetZeroProgressTracker();
  resetNoSelectionTracker();
});

describe.each([
  [false, 1],
  [true, 0],
])('述語が %p のとき', (answer, fired) => {
  beforeEach(() => {
    waiting = answer;
  });

  test('stall', async () => {
    const taskId = await seedTask(themeId, 'done', 'completed');
    await seedItem(taskId, themeId, 'running', 'verify');
    const items = await db.workflowQueueItem.findMany({ where: { taskId } });

    expect(await releaseStaleActiveItems(db as never, themeId, taskId, items)).toBe(fired);
  });

  test('hang backstop', async () => {
    const taskId = await seedTask(themeId, 'in-progress', 'in_progress');
    await seedAutoRun(themeId, taskId);
    const since = new Date(Date.now() - MAX_TASK_WALL_MS * 10).toISOString();

    const handled = await applyTenureWall(
      db as never,
      themeId,
      taskId,
      'priority',
      1,
      since,
      new Map(),
    );

    expect(handled).toBe(fired === 1);
    expect(forceStop).toHaveBeenCalledTimes(fired);
  });

  test('queue-stall sweep', async () => {
    const taskId = await seedHeldTask(themeId, OTHER_CAUSE);
    await seedItem(taskId, themeId, 'running', 'ci_wait');

    expect(await sweepStaleRunningItems(Date.now())).toBe(fired);
  });

  test('orphan re-queue', async () => {
    await seedHeldTask(themeId, OTHER_CAUSE);

    expect(await requeueOrphanTasks(Date.now())).toBe(fired);
  });

  test('zero progress（現在タスク）', async () => {
    const taskId = await seedTask(themeId, 'in-progress', 'in_progress');
    await seedAutoRun(themeId, taskId);
    const now = Date.now();

    await detectZeroProgressWhileRunning(now);
    expect(await detectZeroProgressWhileRunning(now + ZERO_PROGRESS_THRESHOLD_MS + 1)).toBe(fired);
  });

  test('zero progress（現在タスクなし）', async () => {
    await seedTask(themeId, 'todo', 'draft');
    await seedAutoRun(themeId, null);
    const now = Date.now();

    await detectZeroProgressWhileRunning(now);
    expect(await detectZeroProgressWhileRunning(now + NO_SELECTION_THRESHOLD_MS + 1)).toBe(fired);
  });
});

describe('読み取りに失敗したとき、状態を変える検知は操作しない', () => {
  beforeEach(() => {
    readFails = true;
  });

  test('queue-stall sweep は項目を残す', async () => {
    const taskId = await seedHeldTask(themeId);
    await seedItem(taskId, themeId, 'running', 'ci_wait');

    expect(await sweepStaleRunningItems(Date.now())).toBe(0);
  });

  test('orphan re-queue はタスクを戻さない', async () => {
    await seedHeldTask(themeId);

    expect(await requeueOrphanTasks(Date.now())).toBe(0);
  });

  test('判定の直後に項目のフェーズが変わったら取り消さない', async () => {
    readFails = false;
    const taskId = await seedHeldTask(themeId, OTHER_CAUSE);
    const itemId = await seedItem(taskId, themeId, 'running', 'advancing');
    // The hold is written between the check and the cancel.
    read.mockImplementationOnce(async () => {
      await db.workflowQueueItem.update({
        where: { id: itemId },
        data: { currentPhase: 'ci_wait' },
      });
      return false;
    });

    expect(await sweepStaleRunningItems(Date.now())).toBe(0);
    const item = await db.workflowQueueItem.findUniqueOrThrow({ where: { id: itemId } });
    expect(item.status).toBe('running');
  });
});
