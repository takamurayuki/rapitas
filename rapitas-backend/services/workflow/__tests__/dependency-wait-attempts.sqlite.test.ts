/**
 * dependency-wait-attempts.sqlite.test
 *
 * Task 1785: a prerequisite added to a task with a waiting queue item must never
 * spend its retries. Item 5382 of task 1628 (a CI repair admission) was refused
 * four times in 40 seconds, became `failed` and blocked the task.
 */
import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import {
  SHAPES,
  addDependency,
  attempt,
  closeDb,
  itemRow,
  pg,
  queue,
  resetDb,
  runClaimed,
  taskRow,
  type Shape,
} from './dependency-wait.test-support';

const { blockFailedCurrentTask } = await import('../auto-run/auto-run-terminal-block');

afterAll(closeDb);
beforeEach(resetDb, 30_000);

describe('依存待ちの拒否は再試行に数えない', () => {
  test.each(SHAPES.map((shape) => [shape.name, shape] as [string, Shape]))(
    '%s',
    async (_name, shape) => {
      const fixture = await shape.setup();
      await addDependency(fixture);

      const claimed = await attempt(shape, fixture);

      // The first claim must happen, or this row does not cover the refusal at all.
      expect(claimed).toBeGreaterThanOrEqual(1);
      expect(await itemRow(fixture.itemId)).toMatchObject({ status: 'queued', retryCount: 0 });
      expect((await taskRow(fixture.taskId)).status).not.toBe('blocked');
    },
    60_000,
  );
});

test('A9 依存以外の失敗は3回再投入し、4回目で failed と blocked になる', async () => {
  const shape = SHAPES.at(-1)!;
  const fixture = await shape.setup();
  const seen: Array<[string, number]> = [];
  for (let round = 0; round < 4; round++) {
    const item = await queue.dequeue();
    expect(item?.id).toBe(fixture.itemId);
    await runClaimed(fixture, item!, async () => ({
      success: false,
      role: 'implementer',
      status: 'plan_approved',
      error: 'role has no agent assigned',
    }));
    const row = await itemRow(fixture.itemId);
    seen.push([row.status, row.retryCount]);
  }
  expect(seen).toEqual([
    ['queued', 1],
    ['queued', 2],
    ['queued', 3],
    ['failed', 3],
  ]);

  const failed = await itemRow(fixture.itemId);
  const task = await taskRow(fixture.taskId);
  expect(
    await blockFailedCurrentTask(pg, {
      themeId: fixture.themeId,
      taskId: fixture.taskId,
      status: task.status,
      workflowStatus: task.workflowStatus,
      terminalItem: failed,
      errMsg: failed.errorMessage ?? '',
    }),
  ).toBe(true);
  expect((await taskRow(fixture.taskId)).status).toBe('blocked');
}, 60_000);
