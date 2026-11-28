/**
 * ci-wait-progress.sqlite.test
 *
 * Task 1571, real SQLite: the scheduler-side detectors (stall guard, hang backstop, zero
 * progress with and without a current task) leave a CI-waiting task alone, and still fire on
 * their control placements.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';
import {
  db,
  warnings,
  cycleEvents,
  resetFixture,
  seedAutoRun,
  seedHeldTask,
  seedItem,
  seedTask,
  snapshot,
  OTHER_CAUSE,
} from './ci-wait-detectors.support';

// The force-stop reverts a worktree and the selection enqueues work: both are recorded only.
const forceStop = mock(async () => {});
mock.module('../auto-run/auto-run-hang-backstop-stop', () => ({
  forceStopOverWallBudget: forceStop,
  requeueAndResetTenure: async () => {},
}));
mock.module('../auto-run/requeue-if-never-executed', () => ({
  requeueIfNeverExecuted: async () => false,
}));
mock.module('../auto-run/auto-run-advance-select', () => ({
  selectAndEnqueueNextTask: async () => {},
}));
// A test process has just booted, which would clamp every tenure to a few milliseconds.
const realTenure = await import('../auto-run/resume-tenure');
mock.module('../auto-run/resume-tenure', () => ({ ...realTenure, backendBootAt: () => 0 }));

const { releaseStaleActiveItems } = await import('../auto-run/auto-run-stall-guard');
const { applyTenureWall } = await import('../auto-run/auto-run-tenure-guard');
const { detectZeroProgressWhileRunning, resetZeroProgressTracker } =
  await import('../workflow-reconciler-zero-progress');
const { resetNoSelectionTracker, NO_SELECTION_THRESHOLD_MS } =
  await import('../auto-run-no-selection-watch');
const { ZERO_PROGRESS_THRESHOLD_MS } = await import('../queue-stall-policy');
const { MAX_TASK_WALL_MS } = await import('../auto-run/auto-run-selection');

let themeId = 0;

beforeEach(async () => {
  themeId = await resetFixture();
  forceStop.mockClear();
  resetZeroProgressTracker();
  resetNoSelectionTracker();
});

/** Nothing happened: same rows, no WARN, no notification. */
async function expectQuiet(before: unknown): Promise<void> {
  expect(await snapshot()).toEqual(before);
  expect(warnings).toEqual([]);
  expect(await db.notification.count()).toBe(0);
}

/** Two observations further apart than the given threshold; the second one's count. */
async function observeZeroProgress(thresholdMs: number): Promise<number> {
  const now = Date.now();
  await detectZeroProgressWhileRunning(now);
  return detectZeroProgressWhileRunning(now + thresholdMs + 1);
}

describe('stall guard', () => {
  const release = async (taskId: number) =>
    releaseStaleActiveItems(
      db as never,
      themeId,
      taskId,
      await db.workflowQueueItem.findMany({ where: { taskId } }),
    );

  test('CI待ちタスクの項目は解除しない（2 tick）', async () => {
    const taskId = await seedHeldTask(themeId);
    await seedItem(taskId, themeId, 'running', 'ci_wait');
    await seedAutoRun(themeId, taskId);
    const before = await snapshot();

    expect(await release(taskId)).toBe(0);
    expect(await release(taskId)).toBe(0);
    await expectQuiet(before);
  });

  test('対照: 終端タスクの残留項目は解除する', async () => {
    const taskId = await seedTask(themeId, 'done', 'completed');
    const itemId = await seedItem(taskId, themeId, 'running', 'verify');

    expect(await release(taskId)).toBe(1);
    const item = await db.workflowQueueItem.findUniqueOrThrow({ where: { id: itemId } });
    expect(item.status).toBe('cancelled');
    expect(warnings.length).toBeGreaterThan(0);
  });
});

describe('hang backstop', () => {
  const longAgo = () => new Date(Date.now() - MAX_TASK_WALL_MS * 10).toISOString();
  const apply = () =>
    db.themeAutoRun
      .findFirstOrThrow({ where: { themeId } })
      .then((row) =>
        applyTenureWall(
          db as never,
          themeId,
          row.currentTaskId as number,
          'priority',
          1,
          longAgo(),
          new Map(),
        ),
      );

  test('在任が上限の3倍を超えた CI待ちタスクは素通しする', async () => {
    const taskId = await seedHeldTask(themeId);
    await seedItem(taskId, themeId, 'running', 'ci_wait');
    await seedAutoRun(themeId, taskId);
    const before = await snapshot();

    expect(await apply()).toBe(false);
    expect(forceStop).not.toHaveBeenCalled();
    await expectQuiet(before);
  });

  test('枯渇の履歴があっても、最新が CI待ちなら引き渡さない', async () => {
    const taskId = await seedHeldTask(themeId);
    // Older than the hold seedHeldTask records (ten hours ago).
    await db.workflowTransition.create({
      data: {
        taskId,
        fromStatus: 'verify_done',
        toStatus: 'verify_done',
        actor: 'system',
        cause: 'auto_merge_exhausted',
        createdAt: new Date(Date.now() - 11 * 60 * 60 * 1000),
      },
    });
    await seedItem(taskId, themeId, 'running', 'ci_wait');
    await seedAutoRun(themeId, taskId);
    const before = await snapshot();

    expect(await apply()).toBe(false);
    expect(forceStop).not.toHaveBeenCalled();
    await expectQuiet(before);
  });

  test('対照: 同じ配置で最新 cause が auto_merge_exhausted なら引き渡す', async () => {
    const taskId = await seedHeldTask(themeId, 'auto_merge_exhausted');
    await seedItem(taskId, themeId, 'running', 'ci_wait');
    await seedAutoRun(themeId, taskId);

    expect(await apply()).toBe(true);
    const task = await db.task.findUniqueOrThrow({ where: { id: taskId } });
    expect(task.autoRunExcluded).toBe(true);
    expect(warnings.length).toBeGreaterThan(0);
  });

  test('対照: 同じ在任時間で in_progress なら強制停止する', async () => {
    const taskId = await seedTask(themeId, 'in-progress', 'in_progress');
    await seedAutoRun(themeId, taskId);

    expect(await apply()).toBe(true);
    expect(forceStop).toHaveBeenCalledTimes(1);
  });
});

describe('zero progress: CI待ちタスクが現在タスク', () => {
  async function seedCurrent(cause?: string): Promise<number> {
    const taskId = await seedHeldTask(themeId, cause);
    await seedItem(taskId, themeId, 'running', 'ci_wait');
    await seedAutoRun(themeId, taskId);
    return taskId;
  }

  test('件数0・WARN なし・通知なし', async () => {
    const taskId = await seedCurrent();
    const before = await snapshot();

    expect(await observeZeroProgress(ZERO_PROGRESS_THRESHOLD_MS)).toBe(0);
    await expectQuiet(before);
    expect(cycleEvents).toContainEqual([
      'theme.waiting_for_merge',
      expect.objectContaining({ task: taskId, ok: true, cause: 'awaiting_ci' }),
    ]);
  });

  test('対照: 最新 cause が違えば従来の経路を通り WARN が出る', async () => {
    const taskId = await seedCurrent(OTHER_CAUSE);

    expect(await observeZeroProgress(ZERO_PROGRESS_THRESHOLD_MS)).toBe(0);
    expect(warnings.join('\n')).toContain(`liveOrQueuedBehind(task ${taskId})`);
    expect(cycleEvents).toContainEqual([
      'theme.waiting_for_merge',
      expect.objectContaining({ cause: 'workflow_settled_awaiting_merge' }),
    ]);
  });
});

describe('zero progress: 枠を手放して現在タスクが無い', () => {
  /** A has handed its slot back; the follower B stays todo (held by the strict overlap check). */
  async function seedReleased(cause?: string): Promise<void> {
    const waitingId = await seedHeldTask(themeId, cause);
    await seedItem(waitingId, themeId, 'completed', 'awaiting_ci');
    await seedTask(themeId, 'todo', 'draft');
    await seedAutoRun(themeId, null);
  }

  test('しきい時間を超えても件数0・WARN なし・通知なし', async () => {
    await seedReleased();
    const before = await snapshot();

    expect(await observeZeroProgress(NO_SELECTION_THRESHOLD_MS)).toBe(0);
    await expectQuiet(before);
  });

  test('CI待ちが終わった直後は、起点から測り直す', async () => {
    await seedReleased();
    const now = Date.now();
    await detectZeroProgressWhileRunning(now);
    await detectZeroProgressWhileRunning(now + NO_SELECTION_THRESHOLD_MS + 1);
    await db.workflowTransition.updateMany({ data: { cause: OTHER_CAUSE } });

    expect(await detectZeroProgressWhileRunning(now + NO_SELECTION_THRESHOLD_MS + 2)).toBe(0);
    expect(await detectZeroProgressWhileRunning(now + NO_SELECTION_THRESHOLD_MS * 2 + 3)).toBe(1);
  });

  test('対照: 最新 cause が違えば 1件・WARN・通知', async () => {
    await seedReleased(OTHER_CAUSE);

    expect(await observeZeroProgress(NO_SELECTION_THRESHOLD_MS)).toBe(1);
    expect(warnings.length).toBeGreaterThan(0);
    expect(await db.notification.count()).toBe(1);
  });
});
