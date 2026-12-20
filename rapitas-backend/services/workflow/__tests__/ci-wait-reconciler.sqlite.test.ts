/**
 * ci-wait-reconciler.sqlite.test
 *
 * Task 1571, real SQLite: the reconciler-side detectors (queue-stall sweep, queue starvation,
 * orphan re-queue) leave a CI-waiting task alone, and still fire on the same placement when the
 * latest transition cause is a different one.
 */
import { beforeEach, describe, expect, test } from 'bun:test';
import {
  db,
  warnings,
  resetFixture,
  seedHeldTask,
  seedItem,
  seedTask,
  snapshot,
  OTHER_CAUSE,
} from './ci-wait-detectors.support';

const { sweepStaleRunningItems, detectQueueStarvation, resetQueueStarvationTracker } =
  await import('../workflow-reconciler-queue-stall');
const { requeueOrphanTasks } = await import('../workflow-reconciler-requeue');
const { QUEUE_STARVATION_THRESHOLD_MS } = await import('../queue-stall-policy');

let themeId = 0;

beforeEach(async () => {
  themeId = await resetFixture();
  resetQueueStarvationTracker();
});

/** Two observations further apart than the starvation threshold. */
async function observeStarvation(): Promise<number> {
  const now = Date.now();
  await detectQueueStarvation(now);
  return detectQueueStarvation(now + QUEUE_STARVATION_THRESHOLD_MS + 1);
}

/** Nothing happened: same rows, no WARN, no notification. */
async function expectQuiet(before: unknown): Promise<void> {
  expect(await snapshot()).toEqual(before);
  expect(warnings).toEqual([]);
  expect(await db.notification.count()).toBe(0);
}

describe('queue-stall sweep', () => {
  test('CI待ちの古い ci_wait 項目は取り消さない', async () => {
    const taskId = await seedHeldTask(themeId);
    await seedItem(taskId, themeId, 'running', 'ci_wait');
    const before = await snapshot();

    expect(await sweepStaleRunningItems(Date.now())).toBe(0);
    await expectQuiet(before);
  });

  test('対照: 最新 cause が違う同じ配置は取り消す', async () => {
    const taskId = await seedHeldTask(themeId, OTHER_CAUSE);
    const itemId = await seedItem(taskId, themeId, 'running', 'ci_wait');

    expect(await sweepStaleRunningItems(Date.now())).toBe(1);
    const item = await db.workflowQueueItem.findUniqueOrThrow({ where: { id: itemId } });
    expect(item.status).toBe('cancelled');
    expect(warnings.length).toBeGreaterThan(0);
  });
});

describe('queue starvation', () => {
  test('CI待ちタスクの queued 項目だけなら検出しない', async () => {
    const taskId = await seedHeldTask(themeId);
    await seedItem(taskId, themeId, 'queued', 'verify');
    const before = await snapshot();

    expect(await observeStarvation()).toBe(0);
    await expectQuiet(before);
  });

  test('対照: 発行可能な待ち項目なら検出する', async () => {
    // NOTE: a verify_done waiter is never dispatchable whatever its cause (pre-existing rule),
    // so the control has to differ in workflow status as well.
    const taskId = await seedTask(themeId, 'todo', 'draft');
    await seedItem(taskId, themeId, 'queued', 'draft');

    expect(await observeStarvation()).toBe(1);
    expect(warnings.length).toBeGreaterThan(0);
  });
});

describe('orphan re-queue', () => {
  test('PR行も自動マージ方針も無い CI待ちタスクは戻さない', async () => {
    const taskId = await seedHeldTask(themeId);
    await seedItem(taskId, themeId, 'completed', 'awaiting_ci');
    const before = await snapshot();

    expect(await requeueOrphanTasks(Date.now())).toBe(0);
    await expectQuiet(before);
  });

  test('対照: 最新 cause が違う同じ配置は todo へ戻す', async () => {
    const taskId = await seedHeldTask(themeId, OTHER_CAUSE);
    await seedItem(taskId, themeId, 'completed', 'awaiting_ci');

    expect(await requeueOrphanTasks(Date.now())).toBe(1);
    const task = await db.task.findUniqueOrThrow({ where: { id: taskId } });
    expect(task.status).toBe('todo');
  });

  test('出来上がりの確認の後に途切れた公開は、todo に戻さず PR 作成のやり直しへ渡す', async () => {
    const taskId = await seedHeldTask(themeId, 'screen_result_confirmed');

    expect(await requeueOrphanTasks(Date.now())).toBe(1);
    const task = await db.task.findUniqueOrThrow({ where: { id: taskId } });
    expect([task.status, task.workflowStatus]).toEqual(['blocked', 'verify_done']);
    const last = await db.workflowTransition.findFirst({
      where: { taskId },
      orderBy: { id: 'desc' },
    });
    expect(last?.cause).toBe('verify_pr_not_created');
  });
});
