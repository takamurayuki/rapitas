/**
 * approval-slot-release.sqlite.test
 *
 * Task 1736, real SQLite, end to end: a plan waiting for a human is never dequeued for its
 * implementer before approval (the production dequeue path), another task of the same theme is
 * selected while it waits (the scheduler path, even at a global limit of 1), a theme left with
 * only approval waits stays running as a human wait (decision d2), a direct advance right after
 * approval is held by the implementer gate, and a `paused_approval` row from before the change
 * is released through the real paused-theme pass.
 */
import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PrismaClient } from '../../../../generated/prisma-sqlite';
import { SQLITE_INIT_SQL } from '../../../../src/generated/sqlite-init-sql';

const dir = mkdtempSync(join(tmpdir(), 'rapitas-approval-slot-'));
const dbPath = join(dir, 'test.db');
const init = new Database(dbPath);
init.exec(SQLITE_INIT_SQL);
init.close();
const db = new PrismaClient({ datasources: { db: { url: `file:${dbPath}` } } });

const cycle: Array<[string, Record<string, unknown>]> = [];
const logger = { info() {}, debug() {}, warn() {}, error() {} };
mock.module('../../../../config/database', () => ({
  prisma: db,
  ensureDatabaseConnection: async () => {},
}));
mock.module('../../../../config/logger', () => ({
  getBackendLogFilePath: () => '/tmp/backend.log',
  logger,
  createLogger: () => logger,
}));
const realConfig = await import('../../../../config');
mock.module('../../../../config', () => ({
  ...realConfig,
  prisma: db,
  createLogger: () => logger,
}));
mock.module('../../../observability', () => ({
  logCycleEvent: (e: string, p: Record<string, unknown>) => cycle.push([e, p]),
  getCycleLogFilePath: () => '',
}));

// The live system's restart-wait state lives on disk; the dequeue gate must not read it here.
mock.module('../../../scheduling/auto-restart-merged-code/restart-wait', () => ({
  isRestartWaitActive: () => false,
  getRestartWaitStartedAt: () => null,
  resetRestartWaitCache: () => {},
  endRestartWait: () => {},
  expireRestartWaitIfStale: () => false,
  tickRestartWait: async () => {},
}));

// The real selection decides; a hit is queued and becomes the theme's head, as the scheduler does.
const selections: Array<{ found: boolean; taskId?: number; reason?: string; active: number }> = [];
mock.module('../auto-run-advance-select', () => ({
  selectAndEnqueueNextTask: async (p: PrismaClient, themeId: number, order: 'priority') => {
    const { selectNextTask } = await import('../auto-run-selection');
    const { getGlobalAutoRunActiveCount } = await import('../auto-run-global-active-count');
    const active = await getGlobalAutoRunActiveCount(p as never);
    const result = await selectNextTask(p as never, themeId, order, [], active);
    selections.push({ ...result, active });
    if (!result.found) return;
    await db.workflowQueueItem.create({
      data: { taskId: result.taskId, themeId, status: 'running', currentPhase: 'research' },
    });
    await db.themeAutoRun.updateMany({
      where: { themeId },
      data: { currentTaskId: result.taskId },
    });
  },
}));

const { advanceActiveTask } = await import('../auto-run-advance-active');
const { selectNextTask } = await import('../auto-run-selection');
const { parseParkResult } = await import('../parallel/parked-mark');
const { readRecheckMark } = await import('../parallel/recheck/recheck-state');
const { guardParallelRecheck } = await import('../parallel/recheck/recheck-gate');
const { tryDequeueCandidate } = await import('../../queue-dequeue-candidate');
const { processPausedThemesImpl } = await import('../auto-run-lifecycle');
const { releaseApprovalPause } = await import('../approval-pause-release');
const { checkNoSelectionProgress, resetNoSelectionTracker, NO_SELECTION_THRESHOLD_MS } =
  await import('../../auto-run-no-selection-watch');

afterAll(async () => {
  await db.$disconnect();
  rmSync(dir, { recursive: true, force: true });
});

let themeId = 0;
let aId = 0;
let bId = 0;
let aItem = 0;

beforeEach(async () => {
  cycle.length = 0;
  selections.length = 0;
  resetNoSelectionTracker();
  await db.notification.deleteMany();
  await db.workflowFile.deleteMany();
  await db.workflowQueueItem.deleteMany();
  await db.workflowTransition.deleteMany();
  await db.themeAutoRun.deleteMany();
  await db.userSettings.deleteMany();
  await db.task.deleteMany();
  await db.theme.deleteMany();
  await db.userSettings.create({ data: { autoRunMaxConcurrency: 1 } });
  themeId = (
    await db.theme.create({ data: { name: 't', isDevelopment: true, workingDirectory: '/x' } })
  ).id;
  aId = (
    await db.task.create({
      data: { title: 'A', themeId, status: 'in-progress', workflowStatus: 'plan_created' },
    })
  ).id;
  bId = (await db.task.create({ data: { title: 'B', themeId, status: 'todo' } })).id;
  await db.workflowTransition.create({
    data: {
      taskId: aId,
      fromStatus: 'plan_created',
      toStatus: 'plan_created',
      actor: 'system',
      cause: 'plan_forbidden_change_hold',
      metadata: JSON.stringify({ schemaPaths: ['rapitas-backend/prisma/schema/workflow.prisma'] }),
    },
  });
  aItem = (
    await db.workflowQueueItem.create({
      data: { taskId: aId, themeId, status: 'waiting_approval', currentPhase: 'plan' },
    })
  ).id;
  await db.themeAutoRun.create({
    data: { themeId, enabled: true, status: 'running', currentTaskId: aId },
  });
});

const tick = () => advanceActiveTask(db as never, themeId, aId, 'priority', 1, null, new Map());
const item = () => db.workflowQueueItem.findUniqueOrThrow({ where: { id: aItem } });
const theme = () => db.themeAutoRun.findFirstOrThrow({ where: { themeId } });
const approve = () =>
  db.task.update({ where: { id: aId }, data: { workflowStatus: 'plan_approved' } });
const implementerStarted = async () =>
  (await db.workflowQueueItem.count({ where: { taskId: aId, status: 'running' } })) +
  (await db.workflowTransition.count({ where: { taskId: aId, toStatus: 'in_progress' } }));

describe('取り出しの経路（受入条件2）', () => {
  test('承認の前は取り出されず、承認しただけでも選定の前は取り出されない', async () => {
    await tick();
    expect(await tryDequeueCandidate(await item(), 3)).toBeNull();
    await approve();
    expect(await tryDequeueCandidate(await item(), 3)).toBeNull();
    expect(await implementerStarted()).toBe(0);

    // B finishes; the next selection claims A and only then may it be dequeued.
    await db.workflowQueueItem.updateMany({
      where: { taskId: bId },
      data: { status: 'completed' },
    });
    await db.task.update({ where: { id: bId }, data: { status: 'done' } });
    expect(await selectNextTask(db as never, themeId, 'priority', [], 0)).toMatchObject({
      found: true,
      taskId: aId,
    });
    // The scheduler makes the selected task its head (selectAndEnqueueNextTask).
    await db.themeAutoRun.updateMany({ where: { themeId }, data: { currentTaskId: aId } });
    expect(await tryDequeueCandidate(await item(), 3)).not.toBeNull();
  });
});

describe('スケジューラーの経路（受入条件3）', () => {
  test('A の承認待ちの間に同じテーマの B が選ばれる（全体の上限1でも）', async () => {
    await tick();
    expect(selections).toHaveLength(1);
    // The parked item is not counted: the global limit of 1 is free for B.
    expect(selections[0]).toMatchObject({ found: true, taskId: bId, active: 0 });
    const row = await theme();
    expect(row.status).toBe('running');
    expect(row.currentTaskId).toBe(bId);
    expect(parseParkResult((await item()).result)?.kind).toBe('approval');
    expect(await implementerStarted()).toBe(0);
  });

  test('残りの候補が承認待ちだけ → running のまま待ち、見張りは人の判断待ち（parked）とする', async () => {
    await db.task.update({ where: { id: bId }, data: { status: 'done' } });
    await tick();
    expect(selections[0]).toMatchObject({ found: false, reason: 'parallel_conflict' });
    const row = await theme();
    expect(row.status).toBe('running');
    expect(row.currentTaskId).toBeNull();
    const now = Date.now();
    expect(await checkNoSelectionProgress(themeId, now)).toBe('armed');
    expect(await checkNoSelectionProgress(themeId, now + NO_SELECTION_THRESHOLD_MS + 1)).toBe(
      'parked',
    );
  });
});

describe('承認直後の直接 advance', () => {
  test('枠の無い A は実装の関門で保留され、印も項目も書き換えない', async () => {
    await tick();
    await approve();
    const before = await item();
    const count = await db.workflowQueueItem.count({ where: { taskId: aId } });
    const outcome = await guardParallelRecheck(
      aId,
      { role: 'implementer', nextStatus: 'in_progress' } as never,
      { themeId, theme: { workingDirectory: null } } as never,
      'plan_approved' as never,
      'standard',
      { getPrisma: async () => db },
    );
    expect(outcome.done).toBe(true);
    expect((await item()).result).toBe(before.result);
    expect(await db.workflowQueueItem.count({ where: { taskId: aId } })).toBe(count);
    expect(await implementerStarted()).toBe(0);

    await db.workflowQueueItem.updateMany({
      where: { taskId: bId },
      data: { status: 'completed' },
    });
    await db.task.update({ where: { id: bId }, data: { status: 'done' } });
    expect(await selectNextTask(db as never, themeId, 'priority', [], 0)).toMatchObject({
      found: true,
      taskId: aId,
    });
    expect((await readRecheckMark(db as never, aId)).pending).toBe(true);
  });
});

describe('既存の paused_approval 行', () => {
  const pause = () =>
    db.themeAutoRun.updateMany({ where: { themeId }, data: { status: 'paused_approval' } });

  test('本物の見回りで running に戻り、項目は印付き、選定除外は立たない', async () => {
    await pause();
    await processPausedThemesImpl(db as never, [(await theme()) as never]);
    const row = await theme();
    expect(row.status).toBe('running');
    expect(row.currentTaskId).toBeNull();
    expect(parseParkResult((await item()).result)?.kind).toBe('approval');
    const a = await db.task.findUniqueOrThrow({ where: { id: aId } });
    expect(a.autoRunExcluded).toBe(false);
  });

  test('park の後に落ちても、次の見回りで running に戻り枠が外れる', async () => {
    await pause();
    await expect(
      releaseApprovalPause(
        themeId,
        aId,
        { reason: 'forbidden_change_hold', park: true },
        db as never,
        {
          afterPark: async () => {
            throw new Error('process died after the park');
          },
        },
      ),
    ).rejects.toThrow('process died');
    expect((await theme()).status).toBe('paused_approval');
    expect(parseParkResult((await item()).result)?.kind).toBe('approval');

    await processPausedThemesImpl(db as never, [(await theme()) as never]);
    const row = await theme();
    expect(row.status).toBe('running');
    expect(row.currentTaskId).toBeNull();
  });
});
