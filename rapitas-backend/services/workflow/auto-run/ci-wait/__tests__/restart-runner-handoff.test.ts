/**
 * restart-runner-handoff.test
 *
 * Task 1766 against a REAL SQLite database: after a restart the runner takes a CI-waiting task's
 * item again, advances nothing and only waits for the merge. It must hand that item to the CI-wait
 * phase itself so the scheduler's next tick can release the theme's slot.
 */
import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PrismaClient } from '../../../../../generated/prisma-sqlite';
import { SQLITE_INIT_SQL } from '../../../../../src/generated/sqlite-init-sql';

const dir = mkdtempSync(join(tmpdir(), 'rapitas-restart-runner-'));
const dbPath = join(dir, 'test.db');
const init = new Database(dbPath);
init.exec(SQLITE_INIT_SQL);
init.close();
const db = new PrismaClient({ datasources: { db: { url: `file:${dbPath}` } } });

const logger = { info() {}, debug() {}, warn() {}, error() {} };
mock.module('../../../../../config/database', () => ({ prisma: db }));
mock.module('../../../../../config/logger', () => ({
  getBackendLogFilePath: () => '/tmp/backend.log',
  logger,
  createLogger: () => logger,
}));
const realConfig = await import('../../../../../config');
mock.module('../../../../../config', () => ({
  ...realConfig,
  prisma: db,
  createLogger: () => logger,
}));

mock.module('../../../verify-settle-live-verifier', () => ({
  isVerifierStillRunning: async () => false,
}));
mock.module('../../../verify-self-repair', () => ({ hasFreshVerifyRejection: async () => false }));
mock.module('../../../review-hold', () => ({ readReviewHold: async () => null }));
mock.module('../../../verify-settle-artifact-recovery', () => ({
  isAwaitingRequiredMerge: async () => true,
  hasConflictResolutionPending: async () => false,
  isAwaitingStagedPrCompletion: async () => false,
  recoverFromLandedArtifact: async () => false,
}));
mock.module('../../../workflow-runner-events', () => ({
  logPhaseTransition: async () => {},
  broadcastRunnerStatus: () => {},
  broadcastItemUpdate: () => {},
}));
mock.module('../../../subtask-completion-handler', () => ({
  onSubtaskCompleted: async () => {},
  isSubtaskFinished: () => true,
  isSubtaskFailed: () => false,
  isSubtaskPassed: () => true,
  isParentFinalizable: () => true,
}));
mock.module('../../../../agents/stop-task-agents', () => ({
  stopTaskAgents: async () => ({ stoppedCount: 0, executionIds: [] }),
  stopThemeAgents: async () => ({ stoppedCount: 0, executionIds: [] }),
}));
const advanceWorkflowMock = mock(async () => ({
  success: true,
  role: 'implementer',
  status: 'verify_done',
  skipped: false,
}));
mock.module('../../../workflow-orchestrator', () => ({
  WorkflowOrchestrator: { getInstance: () => ({ advanceWorkflow: advanceWorkflowMock }) },
}));
mock.module('../../../../observability', () => ({ logCycleEvent: () => {} }));
mock.module('../../auto-run-lifecycle', () => ({ broadcastAutoRunUpdateImpl: () => {} }));
const selectNextMock = mock(async () => {});
mock.module('../../auto-run-advance-select', () => ({
  selectAndEnqueueNextTask: selectNextMock,
}));

const { WorkflowRunner } = await import('../../../workflow-runner');
const { releaseAwaitingCiSlot } = await import('../../auto-run-release-awaiting-ci');
const { mapToQueueItem } = await import('../../../queue-item-mapper');

afterAll(async () => {
  await db.$disconnect();
  rmSync(dir, { recursive: true, force: true });
});

let themeId = 0;
let taskId = 0;

beforeEach(async () => {
  advanceWorkflowMock.mockClear();
  selectNextMock.mockClear();
  (WorkflowRunner as unknown as { instance: unknown }).instance = undefined;
  await db.workflowQueueItem.deleteMany();
  await db.workflowTransition.deleteMany();
  await db.themeAutoRun.deleteMany();
  await db.task.deleteMany();
  await db.theme.deleteMany();
  themeId = (
    await db.theme.create({ data: { name: 't', isDevelopment: true, workingDirectory: '/x' } })
  ).id;
  taskId = (
    await db.task.create({
      data: { title: 'A', themeId, status: 'in-progress', workflowStatus: 'verify_done' },
    })
  ).id;
  await db.workflowTransition.create({
    data: {
      taskId,
      fromStatus: 'verify_done',
      toStatus: 'verify_done',
      actor: 'system',
      cause: 'verify_awaiting_required_merge',
    },
  });
  await db.themeAutoRun.create({
    data: { themeId, enabled: true, status: 'running', currentTaskId: taskId },
  });
});

/** Poll until `check` answers true or the deadline passes. */
async function waitFor(check: () => Promise<boolean>, ms = 6_000): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await check()) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return false;
}

describe('a re-claimed item of a CI-waiting task', () => {
  // `advancing` is what a forced kill (no shutdown handler) leaves on the item.
  for (const phase of ['in_progress', 'advancing']) {
    test(`phase ${phase}: the waiting runner hands it over and the next tick frees the slot`, async () => {
      const itemId = (
        await db.workflowQueueItem.create({
          data: {
            taskId,
            themeId,
            status: 'running',
            currentPhase: phase,
            startedAt: new Date(),
          },
        })
      ).id;
      const row = () => db.workflowQueueItem.findUniqueOrThrow({ where: { id: itemId } });
      const runner = WorkflowRunner.getInstance() as unknown as {
        executeWorkflowItem(item: unknown): Promise<void>;
        getActiveTaskIds(): number[];
      };
      const running = runner.executeWorkflowItem(mapToQueueItem(await row()));
      try {
        expect(await waitFor(async () => (await row()).currentPhase === 'ci_wait')).toBe(true);
        // The runner keeps waiting: only the phase changed.
        expect(runner.getActiveTaskIds()).toEqual([taskId]);
        expect((await row()).status).toBe('running');

        await releaseAwaitingCiSlot(db as never, themeId, taskId, 'priority', 1, new Map());

        expect(await row()).toMatchObject({ status: 'completed', currentPhase: 'awaiting_ci' });
        const autoRun = await db.themeAutoRun.findFirstOrThrow({ where: { themeId } });
        expect(autoRun.currentTaskId).toBeNull();
        expect(selectNextMock).toHaveBeenCalledTimes(1);
        await running;
        expect(runner.getActiveTaskIds()).toEqual([]);
        expect(advanceWorkflowMock).not.toHaveBeenCalled();
        // Withdrawing must not rewrite the handed-back item.
        expect(await row()).toMatchObject({ status: 'completed', currentPhase: 'awaiting_ci' });
      } finally {
        // Ends the runner's wait even when an assertion above failed (no hang on the old code).
        await db.task.update({
          where: { id: taskId },
          data: { status: 'done', workflowStatus: 'completed' },
        });
        await running;
      }
    }, 20_000);
  }
});
