/**
 * workflow-runner.reclaim.integration.test
 *
 * Task 1618 against a REAL SQLite database: once an item is re-claimed (still `running`, new
 * `startedAt`), the runner of the earlier claim writes nothing, retries nothing and runs none of the
 * follow-up side effects. The controls show the same writes still land for the current claim.
 */
import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PrismaClient } from '../../generated/prisma-sqlite';
import { SQLITE_INIT_SQL } from '../../src/generated/sqlite-init-sql';

const dir = mkdtempSync(join(tmpdir(), 'rapitas-runner-reclaim-'));
const dbPath = join(dir, 'test.db');
// NOTE: The runner reads the restart-wait state from RAPITAS_DATA_DIR; a live system's active wait
// would otherwise refuse every dispatch in this test.
const savedDataDir = process.env.RAPITAS_DATA_DIR;
process.env.RAPITAS_DATA_DIR = dir;
const init = new Database(dbPath);
init.exec(SQLITE_INIT_SQL);
init.close();
const db = new PrismaClient({ datasources: { db: { url: `file:${dbPath}` } } });

const infoMock = mock((..._a: unknown[]) => {});
const logger = { info: infoMock, debug() {}, warn() {}, error() {} };
mock.module('../../config/database', () => ({ prisma: db }));
mock.module('../../config/logger', () => ({
  getBackendLogFilePath: () => '/tmp/backend.log',
  logger,
  createLogger: () => logger,
}));
const realConfig = await import('../../config');
mock.module('../../config', () => ({ ...realConfig, prisma: db, createLogger: () => logger }));
const realGate = await import('./queue-provider-gate');
mock.module('./queue-provider-gate', () => ({
  ...realGate,
  isProviderOutageFailure: async () => false,
}));
mock.module('./verify-settle-live-verifier', () => ({ isVerifierStillRunning: async () => false }));
mock.module('./verify-self-repair', () => ({ hasFreshVerifyRejection: async () => false }));
mock.module('./review-hold', () => ({ readReviewHold: async () => null }));
mock.module('./workflow-runner-events', () => ({
  logPhaseTransition: async () => {},
  broadcastRunnerStatus: () => {},
  broadcastItemUpdate: () => {},
}));
const onSubtaskCompletedMock = mock(async () => {});
mock.module('./subtask-completion-handler', () => ({
  onSubtaskCompleted: onSubtaskCompletedMock,
  isSubtaskFinished: () => true,
  isSubtaskFailed: () => false,
  isSubtaskPassed: () => true,
  isParentFinalizable: () => true,
}));
const stopTaskAgentsMock = mock(async () => ({ stoppedCount: 0, executionIds: [] }));
mock.module('../agents/stop-task-agents', () => ({
  stopTaskAgents: stopTaskAgentsMock,
  stopThemeAgents: async () => ({ stoppedCount: 0, executionIds: [] }),
}));

let advance: () => Promise<Record<string, unknown>>;
mock.module('./workflow-orchestrator', () => ({
  WorkflowOrchestrator: { getInstance: () => ({ advanceWorkflow: () => advance() }) },
}));

const { WorkflowRunner } = await import('./workflow-runner');
const { WorkflowQueueService } = await import('./workflow-queue');
const { mapToQueueItem } = await import('./queue-item-mapper');

afterAll(async () => {
  if (savedDataDir === undefined) delete process.env.RAPITAS_DATA_DIR;
  else process.env.RAPITAS_DATA_DIR = savedDataDir;
  await db.$disconnect();
  rmSync(dir, { recursive: true, force: true });
});

const T1 = new Date('2026-11-29T00:00:00.000Z');
const T2 = new Date('2026-11-29T00:05:00.000Z');
const STATES = ['queued', 'waiting_approval', 'cancelled', 'completed', 'failed'] as const;

let taskId = 0;
let itemId = 0;

beforeEach(async () => {
  infoMock.mockClear();
  onSubtaskCompletedMock.mockClear();
  stopTaskAgentsMock.mockClear();
  advance = async () => ({
    success: true,
    skipped: true,
    role: 'implementer',
    status: 'implement',
  });
  (WorkflowRunner as unknown as { instance: unknown }).instance = undefined;
  await db.workflowQueueItem.deleteMany();
  await db.workflowTransition.deleteMany();
  await db.task.deleteMany();
  const parent = await db.task.create({ data: { title: 'P', status: 'in-progress' } });
  taskId = (
    await db.task.create({
      data: {
        title: 'S',
        status: 'in-progress',
        workflowStatus: 'in_progress',
        parentId: parent.id,
      },
    })
  ).id;
  itemId = (
    await db.workflowQueueItem.create({
      data: { taskId, status: 'running', currentPhase: 'in_progress', startedAt: T1 },
    })
  ).id;
});

const itemRow = () => db.workflowQueueItem.findUniqueOrThrow({ where: { id: itemId } });
const taskRow = () => db.task.findUniqueOrThrow({ where: { id: taskId } });
const reclaim = () =>
  db.workflowQueueItem.update({ where: { id: itemId }, data: { startedAt: T2 } });

/** Run the runner on the row as it was claimed (T1). */
async function runRunner(): Promise<void> {
  const runner = WorkflowRunner.getInstance() as unknown as {
    executeWorkflowItem(item: unknown): Promise<void>;
  };
  await runner.executeWorkflowItem(mapToQueueItem(await itemRow()));
}

async function guardFor(claimedAt: Date | null) {
  const { guardQueueWrites } = await import('./workflow-runner-queue-guard');
  return guardQueueWrites(
    WorkflowQueueService.getInstance(),
    { itemId, claimedAt },
    taskId,
    () => 'in_progress',
  );
}

describe('the runner of a re-claimed item (task 1618)', () => {
  test('a skipped advance does not put the new claim back in the queue', async () => {
    advance = async () => {
      await reclaim();
      return { success: true, skipped: true, role: 'implementer', status: 'in_progress' };
    };
    await runRunner();
    expect(await itemRow()).toMatchObject({ status: 'running', startedAt: T2 });
  });

  test('none of the five write-backs applies, and each skip is logged', async () => {
    const queue = await guardFor(T1);
    await reclaim();
    const before = await itemRow();
    for (const status of STATES) {
      infoMock.mockClear();
      expect(await queue.updateStatus(itemId, status, { errorMessage: 'old' })).toBe(false);
      expect(await itemRow()).toEqual(before);
      expect(infoMock.mock.calls.some((c) => (c[0] as { itemId?: number }).itemId === itemId)).toBe(
        true,
      );
    }
    expect(await queue.updateStatus(itemId, 'running', { currentPhase: 'verify' })).toBe(false);
    expect(await itemRow()).toEqual(before);
  });

  test('a retry is superseded: status, startedAt and retryCount stay', async () => {
    const queue = await guardFor(T1);
    await reclaim();
    for (const retryCount of [0, 3]) {
      await db.workflowQueueItem.update({ where: { id: itemId }, data: { retryCount } });
      const before = await itemRow();
      expect(await queue.retryIfPossible(itemId, 'boom')).toBe('superseded');
      expect(await itemRow()).toEqual(before);
    }
  });

  test('the retry write itself is conditional (re-claim between the claim and the retry)', async () => {
    await reclaim();
    for (const retryCount of [0, 3]) {
      await db.workflowQueueItem.update({ where: { id: itemId }, data: { retryCount } });
      const before = await itemRow();
      const onSuperseded = mock(() => {});
      const retried = await WorkflowQueueService.getInstance().retryIfPossible(itemId, 'boom', {
        startedAt: T1,
        onSuperseded,
      });
      expect(retried).toBe(false);
      expect(onSuperseded).toHaveBeenCalledTimes(1);
      expect(await itemRow()).toEqual(before);
    }
  });

  test('a thrown phase after a re-claim touches neither the subtask nor the agents', async () => {
    await db.workflowQueueItem.update({ where: { id: itemId }, data: { retryCount: 3 } });
    advance = async () => {
      await reclaim();
      throw new Error('phase crashed');
    };
    await runRunner();
    expect(await itemRow()).toMatchObject({ status: 'running', startedAt: T2, retryCount: 3 });
    expect((await taskRow()).status).toBe('in-progress');
    expect(stopTaskAgentsMock).not.toHaveBeenCalled();
    expect(onSubtaskCompletedMock).not.toHaveBeenCalled();
  });

  test('a failed result after a re-claim is not retried', async () => {
    advance = async () => {
      await reclaim();
      return { success: false, role: 'implementer', status: 'in_progress', error: 'x' };
    };
    await runRunner();
    expect(await itemRow()).toMatchObject({ status: 'running', startedAt: T2, retryCount: 0 });
    expect((await taskRow()).status).toBe('in-progress');
    expect(stopTaskAgentsMock).not.toHaveBeenCalled();
  });

  test('the verify wait stops for a claim that was taken over', async () => {
    const { waitForVerifyCompletion } = await import('./workflow-runner-verify-settle');
    await db.task.update({ where: { id: taskId }, data: { workflowStatus: 'verify_done' } });
    await reclaim();
    const signal = new AbortController().signal;
    expect(await waitForVerifyCompletion(taskId, signal, itemId, T1)).toBe('awaiting_ci');
  });
});

describe('control: the current claim writes as before', () => {
  test('all five write-backs apply', async () => {
    for (const status of STATES) {
      await db.workflowQueueItem.update({ where: { id: itemId }, data: { status: 'running' } });
      const queue = await guardFor(T1);
      expect(await queue.updateStatus(itemId, status)).toBe(true);
      expect((await itemRow()).status).toBe(status);
    }
  });

  test('a claim with no startedAt matches only a row with none', async () => {
    const stale = await guardFor(null);
    expect(await stale.updateStatus(itemId, 'queued')).toBe(false);
    await db.workflowQueueItem.update({ where: { id: itemId }, data: { startedAt: null } });
    expect(await stale.updateStatus(itemId, 'queued')).toBe(true);
  });

  test('a retry with budget left is re-queued', async () => {
    const queue = await guardFor(T1);
    expect(await queue.retryIfPossible(itemId, 'boom')).toBe('retried');
    expect(await itemRow()).toMatchObject({ status: 'queued', retryCount: 1, startedAt: null });
  });

  test('an exhausted retry fails the item and still notifies the parent', async () => {
    await db.workflowQueueItem.update({ where: { id: itemId }, data: { retryCount: 3 } });
    advance = async () => {
      throw new Error('phase crashed');
    };
    await runRunner();
    expect((await itemRow()).status).toBe('failed');
    expect((await taskRow()).status).toBe('failed');
    expect(onSubtaskCompletedMock).toHaveBeenCalledTimes(1);
  });
});
