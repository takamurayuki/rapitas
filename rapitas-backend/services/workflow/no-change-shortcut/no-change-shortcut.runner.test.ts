/**
 * no-change-shortcut.runner.test
 *
 * Task 2023: through the runner's own item loop, a verifier that could not be
 * started or ran out of time hands the task to the planner without a retry.
 */
import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import type { ItemLoopDeps } from '../workflow-runner-item-loop';
import type { WorkflowAdvanceResult } from '../workflow-types';
import {
  addRun,
  causesOf,
  db,
  dispose,
  seedResearched,
  taskRow,
} from './no-change-shortcut.test-helpers';

mock.module('../../observability', () => ({ logCycleEvent: () => {} }));
const restartWait = await import('../../scheduling/auto-restart-merged-code/restart-wait');
mock.module('../../scheduling/auto-restart-merged-code/restart-wait', () => ({
  ...restartWait,
  isRestartWaitActive: () => false,
}));

const { runPreflight } = await import('../workflow-orchestrator-preflight');
const { WorkflowQueueService } = await import('../workflow-queue');
const { runItemPhaseLoop } = await import('../workflow-runner-item-loop');
const { settleItemError } = await import('../workflow-runner-item-errors');
const queue = WorkflowQueueService.getInstance();

const TIMED_OUT = 'Execution exceeded its wall-clock timeout';

afterAll(dispose);
beforeEach(async () => {
  queue.setMaxConcurrency(1);
  await db.workflowQueueItem.deleteMany();
});

/** Run the real item loop; the advance enters the shortcut and then fails as `fail` says. */
async function runFailing(fail: () => WorkflowAdvanceResult, stop = false) {
  const { taskId, themeId } = await seedResearched();
  const waiting = await queue.enqueue({ taskId, themeId });
  const item = await queue.dequeue();
  expect(item?.id).toBe(waiting.id);
  const abortController = new AbortController();
  const deps = {
    queue,
    orchestrator: {
      advanceWorkflow: async () => {
        const preflight = await runPreflight(taskId);
        expect(preflight.done ? null : preflight.currentStatus).toBe('in_progress');
        await addRun(taskId, 'workflow-verifier', { status: 'failed' });
        if (stop) {
          await db.workflowQueueItem.update({
            where: { id: item!.id },
            data: { status: 'cancelled' },
          });
          abortController.abort();
        }
        return fail();
      },
    },
    broadcastItemUpdate: () => {},
    logPhaseTransition: async () => {},
  } as unknown as ItemLoopDeps;
  const execution = { currentPhase: item!.currentPhase } as never;
  try {
    await runItemPhaseLoop(deps, item!, execution, abortController);
  } catch (error) {
    await settleItemError(deps, item!, execution, error);
  }
  return { taskId, itemId: item!.id };
}

const failed = (error: string): WorkflowAdvanceResult => ({
  success: false,
  role: 'verifier',
  status: 'in_progress',
  error,
});
const thrown = (error: string) => (): never => {
  throw new Error(error);
};

/** Queued again for the planner, with nothing counted against the task. */
async function expectFreeRequeue(taskId: number, itemId: number) {
  expect(await db.workflowQueueItem.findUniqueOrThrow({ where: { id: itemId } })).toMatchObject({
    status: 'queued',
    currentPhase: 'research_done',
    retryCount: 0,
  });
  expect((await taskRow(taskId)).workflowStatus).toBe('research_done');
  expect((await causesOf(taskId)).filter((c) => c === 'no_change_shortcut_withdrawn')).toHaveLength(
    1,
  );
}

describe('起動失敗でも再試行を数えず計画役', () => {
  test('失敗の結果', async () => {
    const { taskId, itemId } = await runFailing(() => failed('spawn ENOENT'));

    await expectFreeRequeue(taskId, itemId);
  }, 60_000);

  test('例外', async () => {
    const { taskId, itemId } = await runFailing(thrown('spawn ENOENT'));

    await expectFreeRequeue(taskId, itemId);
  }, 60_000);
});

describe('時間切れでも再試行を数えず計画役', () => {
  test('失敗の結果', async () => {
    const { taskId, itemId } = await runFailing(() => failed(TIMED_OUT));

    await expectFreeRequeue(taskId, itemId);
  }, 60_000);

  test('例外', async () => {
    const { taskId, itemId } = await runFailing(thrown(TIMED_OUT));

    await expectFreeRequeue(taskId, itemId);
  }, 60_000);
});

test('停止で取り消された項目はqueuedに戻さない', async () => {
  const { itemId } = await runFailing(() => failed('stopped'), true);

  expect(await db.workflowQueueItem.findUniqueOrThrow({ where: { id: itemId } })).toMatchObject({
    status: 'cancelled',
    retryCount: 0,
  });
}, 60_000);
