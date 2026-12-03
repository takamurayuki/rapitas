/**
 * restart-orphan-item.test
 *
 * Task 1766 against a REAL SQLite database: the scheduler's tick releases a CI-waiting task's
 * `running` item only when it can prove nobody owns it; every other shape keeps the theme's slot.
 */
import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PrismaClient } from '../../../../../generated/prisma-sqlite';
import { SQLITE_INIT_SQL } from '../../../../../src/generated/sqlite-init-sql';

const dir = mkdtempSync(join(tmpdir(), 'rapitas-restart-orphan-'));
const dbPath = join(dir, 'test.db');
const init = new Database(dbPath);
init.exec(SQLITE_INIT_SQL);
init.close();
const db = new PrismaClient({ datasources: { db: { url: `file:${dbPath}` } } });
// Synchronous second connection: lets a sync mock re-claim an item between judgement and write.
const raw = new Database(dbPath);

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
mock.module('../../../../observability', () => ({ logCycleEvent: () => {} }));
mock.module('../../../../memory/timeline', () => ({ appendEvent: async () => {} }));
mock.module('../../auto-run-lifecycle', () => ({ broadcastAutoRunUpdateImpl: () => {} }));
const selectNextMock = mock(async () => {});
mock.module('../../auto-run-advance-select', () => ({
  selectAndEnqueueNextTask: selectNextMock,
}));

let runnerTaskIds: () => number[] = () => [];
mock.module('../../../workflow-runner', () => ({
  WorkflowRunner: { getInstance: () => ({ getActiveTaskIds: () => runnerTaskIds() }) },
}));

const { releaseAwaitingCiSlot } = await import('../../auto-run-release-awaiting-ci');
const { acquireDirectSlot } = await import('../../../workflow-direct-slot');
const { registerExecution, resetExecutionLedger } =
  await import('../../../../scheduling/auto-restart-merged-code/execution-ledger');
const { registerVerifyCompletion, resetVerifyCompletionRegistry } =
  await import('../../../verify-completion-inflight');

afterAll(async () => {
  raw.close();
  await db.$disconnect();
  rmSync(dir, { recursive: true, force: true });
});

const MINUTE = 60_000;
const ago = (ms: number) => new Date(Date.now() - ms);
let themeId = 0;
let taskId = 0;

beforeEach(async () => {
  runnerTaskIds = () => [];
  selectNextMock.mockClear();
  resetExecutionLedger();
  resetVerifyCompletionRegistry();
  await db.workflowQueueItem.deleteMany();
  await db.workflowTransition.deleteMany();
  await db.agentExecution.deleteMany();
  await db.agentSession.deleteMany();
  await db.developerModeConfig.deleteMany();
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

const seedItem = (data: { status?: string; currentPhase?: string; startedAt?: Date | null } = {}) =>
  db.workflowQueueItem.create({
    data: {
      taskId,
      themeId,
      status: 'running',
      currentPhase: 'in_progress',
      startedAt: ago(10 * MINUTE),
      ...data,
    },
  });

const items = () => db.workflowQueueItem.findMany({ where: { taskId }, orderBy: { id: 'asc' } });
const shape = async () =>
  (await items()).map((i) => ({ status: i.status, currentPhase: i.currentPhase }));
const tick = (client: unknown = db) =>
  releaseAwaitingCiSlot(client as never, themeId, taskId, 'priority', 1, new Map());

/** Two ticks must leave every item and the slot exactly as they were. */
async function expectHeld(client: unknown = db): Promise<void> {
  const before = await shape();
  expect(await tick(client)).toBe(true);
  expect(await tick(client)).toBe(true);
  expect(await shape()).toEqual(before);
  const autoRun = await db.themeAutoRun.findFirstOrThrow({ where: { themeId } });
  expect(autoRun.currentTaskId).toBe(taskId);
  expect(selectNextMock).not.toHaveBeenCalled();
}

describe('an item nobody owns', () => {
  for (const phase of ['in_progress', 'advancing']) {
    test(`phase ${phase}: parked on one tick, released on the next`, async () => {
      await seedItem({ currentPhase: phase });
      await tick();
      expect(await shape()).toEqual([{ status: 'running', currentPhase: 'ci_wait' }]);
      await tick();
      expect(await shape()).toEqual([{ status: 'completed', currentPhase: 'awaiting_ci' }]);
      const autoRun = await db.themeAutoRun.findFirstOrThrow({ where: { themeId } });
      expect(autoRun.currentTaskId).toBeNull();
      expect(selectNextMock).toHaveBeenCalledTimes(1);
    });
  }
});

describe('the slot is kept', () => {
  test('the runner is advancing on the item', async () => {
    await seedItem({ currentPhase: 'advancing' });
    runnerTaskIds = () => [taskId];
    await expectHeld();
  });

  test('a direct advance holds the slot (ledger registered)', async () => {
    const slot = await acquireDirectSlot(taskId, 1);
    expect(slot.status).toBe('acquired');
    await db.workflowQueueItem.updateMany({
      where: { taskId },
      data: { startedAt: ago(10 * MINUTE) },
    });
    registerExecution(taskId);
    await expectHeld();
  });

  test('a direct slot that was just taken (not in the ledger yet)', async () => {
    expect((await acquireDirectSlot(taskId, 1)).status).toBe('acquired');
    await expectHeld();
  });

  test('still inside the grace period', async () => {
    await seedItem({ startedAt: ago(4 * MINUTE) });
    await expectHeld();
  });

  test('a CI repair item is queued behind the running one', async () => {
    await seedItem();
    await seedItem({ status: 'queued', currentPhase: 'implement', startedAt: null });
    await expectHeld();
  });

  test('another item of the task waits for an approval', async () => {
    await seedItem();
    await seedItem({ status: 'waiting_approval', currentPhase: 'plan_created' });
    await expectHeld();
  });

  test('the post-verify automation is in flight', async () => {
    await seedItem();
    registerVerifyCompletion(taskId, new Promise(() => {}));
    await expectHeld();
  });

  const seedLiveExecution = async () => {
    const config = await db.developerModeConfig.create({ data: { taskId } });
    const session = await db.agentSession.create({ data: { configId: config.id } });
    await db.agentExecution.create({
      data: { sessionId: session.id, command: 'x', status: 'running', heartbeatAt: new Date() },
    });
  };

  test('a live execution exists', async () => {
    await seedItem();
    await seedLiveExecution();
    await expectHeld();
  });

  test('a live execution the earlier liveness check could not read', async () => {
    await seedItem();
    await seedLiveExecution();
    // Only the first read fails: hasLiveExecution swallows it and answers "none".
    let reads = 0;
    const flaky = new Proxy(db, {
      get: (target, prop) =>
        prop === 'agentExecution'
          ? {
              findFirst: async (args: Parameters<typeof db.agentExecution.findFirst>[0]) => {
                if (reads++ === 0) throw new Error('SQLITE_BUSY');
                return db.agentExecution.findFirst(args);
              },
            }
          : Reflect.get(target, prop),
    });
    expect(await tick(flaky)).toBe(true);
    expect(reads).toBe(2);
    expect(await shape()).toEqual([{ status: 'running', currentPhase: 'in_progress' }]);
  });

  test('the item has no startedAt', async () => {
    await seedItem({ startedAt: null });
    await expectHeld();
  });

  test('the runner registry cannot be read', async () => {
    await seedItem();
    runnerTaskIds = () => {
      throw new Error('registry unavailable');
    };
    await expectHeld();
  });

  test('the execution lookup fails', async () => {
    await seedItem();
    const broken = new Proxy(db, {
      get: (target, prop) =>
        prop === 'agentExecution'
          ? {
              findFirst: async () => {
                throw new Error('SQLITE_BUSY');
              },
            }
          : Reflect.get(target, prop),
    });
    await expectHeld(broken);
  });

  test('the item is taken again between the judgement and the write', async () => {
    const item = await seedItem();
    const reclaimedAt = Date.now();
    // The registry is read after the item rows and before the write.
    runnerTaskIds = () => {
      raw.run('UPDATE WorkflowQueueItem SET startedAt = ? WHERE id = ?', [reclaimedAt, item.id]);
      return [];
    };
    await tick();
    const [after] = await items();
    expect(after.startedAt?.getTime()).toBe(reclaimedAt);
    expect(after).toMatchObject({ status: 'running', currentPhase: 'in_progress' });
    expect(selectNextMock).not.toHaveBeenCalled();
  });
});
