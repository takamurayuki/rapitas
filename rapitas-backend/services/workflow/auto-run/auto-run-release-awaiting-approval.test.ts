/**
 * auto-run-release-awaiting-approval.test
 *
 * Task 1736 acceptance table against a REAL SQLite database: every kind of plan approval wait
 * (replan limit, protected path, forbidden schema change, manual-approval setting) gives its
 * theme slot back through the production tick step (advanceActiveTask), and the outcomes after
 * approval, rejection and the interleavings a crash can leave behind.
 */
import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PrismaClient } from '../../../generated/prisma-sqlite';
import { SQLITE_INIT_SQL } from '../../../src/generated/sqlite-init-sql';

const dir = mkdtempSync(join(tmpdir(), 'rapitas-approval-release-'));
const dbPath = join(dir, 'test.db');
const init = new Database(dbPath);
init.exec(SQLITE_INIT_SQL);
init.close();
const db = new PrismaClient({ datasources: { db: { url: `file:${dbPath}` } } });

const cycle: Array<[string, Record<string, unknown>]> = [];
const logger = { info() {}, debug() {}, warn() {}, error() {} };
mock.module('../../../config/database', () => ({ prisma: db }));
mock.module('../../../config/logger', () => ({
  getBackendLogFilePath: () => '/tmp/backend.log',
  logger,
  createLogger: () => logger,
}));
const realConfig = await import('../../../config');
mock.module('../../../config', () => ({ ...realConfig, prisma: db, createLogger: () => logger }));
mock.module('../../observability', () => ({
  logCycleEvent: (e: string, p: Record<string, unknown>) => cycle.push([e, p]),
  getCycleLogFilePath: () => '',
}));
// The live system's restart-wait state lives on disk; the dequeue gate must not read it here.
mock.module('../../scheduling/auto-restart-merged-code/restart-wait', () => ({
  isRestartWaitActive: () => false,
  getRestartWaitStartedAt: () => null,
  resetRestartWaitCache: () => {},
  endRestartWait: () => {},
  expireRestartWaitIfStale: () => false,
  tickRestartWait: async () => {},
}));
mock.module('./auto-run-lifecycle', () => ({ broadcastAutoRunUpdateImpl: () => {} }));

// The real selection decides; a hit is queued and becomes the theme's head, as the scheduler does.
const selections: Array<{ found: boolean; taskId?: number; reason?: string }> = [];
mock.module('./auto-run-advance-select', () => ({
  selectAndEnqueueNextTask: async (p: PrismaClient, themeId: number, order: 'priority') => {
    const { selectNextTask } = await import('./auto-run-selection');
    const { getGlobalAutoRunActiveCount } = await import('./auto-run-global-active-count');
    const active = await getGlobalAutoRunActiveCount(p as never);
    const result = await selectNextTask(p as never, themeId, order, [], active);
    selections.push(result);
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

const { advanceActiveTask } = await import('./auto-run-advance-active');
const { parkApprovalWait, releaseAwaitingApprovalSlot } =
  await import('./auto-run-release-awaiting-approval');
const { selectNextTask } = await import('./auto-run-selection');
const { parseParkResult } = await import('./parallel/parked-mark');
const { readRecheckMark } = await import('./parallel/recheck/recheck-state');
const { tryDequeueCandidate } = await import('../queue-dequeue-candidate');

afterAll(async () => {
  await db.$disconnect();
  rmSync(dir, { recursive: true, force: true });
});

let themeId = 0;
let aId = 0;
let bId = 0;

beforeEach(async () => {
  cycle.length = 0;
  selections.length = 0;
  await db.notification.deleteMany();
  await db.workflowFile.deleteMany();
  await db.workflowQueueItem.deleteMany();
  await db.workflowTransition.deleteMany();
  await db.agentExecution.deleteMany();
  await db.agentSession.deleteMany();
  await db.developerModeConfig.deleteMany();
  await db.themeAutoRun.deleteMany();
  await db.userSettings.deleteMany();
  await db.task.deleteMany();
  await db.theme.deleteMany();
  themeId = (
    await db.theme.create({ data: { name: 't', isDevelopment: true, workingDirectory: '/x' } })
  ).id;
  aId = (
    await db.task.create({
      data: { title: 'A', themeId, status: 'in-progress', workflowStatus: 'plan_created' },
    })
  ).id;
  bId = (await db.task.create({ data: { title: 'B', themeId, status: 'todo' } })).id;
  await db.themeAutoRun.create({
    data: { themeId, enabled: true, status: 'running', currentTaskId: aId },
  });
});

async function hold(cause: string, metadata: Record<string, unknown> = {}): Promise<number> {
  await db.workflowTransition.create({
    data: {
      taskId: aId,
      fromStatus: 'plan_created',
      toStatus: 'plan_created',
      actor: 'system',
      cause,
      metadata: JSON.stringify(metadata),
    },
  });
  const item = await db.workflowQueueItem.create({
    data: { taskId: aId, themeId, status: 'waiting_approval', currentPhase: 'plan' },
  });
  return item.id;
}

const tick = () => advanceActiveTask(db as never, themeId, aId, 'priority', 1, null, new Map());
const itemOf = (id: number) => db.workflowQueueItem.findUniqueOrThrow({ where: { id } });
const theme = () => db.themeAutoRun.findFirstOrThrow({ where: { themeId } });
const setStatus = (workflowStatus: string) =>
  db.task.update({ where: { id: aId }, data: { workflowStatus } });

async function expectReleased(itemId: number): Promise<void> {
  const item = await itemOf(itemId);
  expect(item.status).toBe('queued');
  expect(parseParkResult(item.result)?.kind).toBe('approval');
  const row = await theme();
  expect(row.status).toBe('running');
  expect(row.currentTaskId).toBe(bId);
  expect(selections).toHaveLength(1);
  expect(selections[0]).toMatchObject({ found: true, taskId: bId });
  expect(cycle.some(([e, p]) => e === 'task.awaiting_approval' && p.task === aId)).toBe(true);
  expect(
    await db.notification.count({ where: { type: 'auto_run_awaiting_approval' } }),
  ).toBeLessThanOrEqual(1);
}

describe('枠の扱い（受入条件1のケースの表）', () => {
  test('作り直しの上限で承認待ち → 枠を離す', async () => {
    const itemId = await hold('plan_growth_hold', { reason: 'replan_limit' });
    await tick();
    await expectReleased(itemId);
  });

  test('保護パスで承認待ち（同伴なし）→ 枠を離し、テーマは一度も止めない', async () => {
    const itemId = await hold('plan_forbidden_change_hold', { protectedPaths: ['.husky/x'] });
    await tick();
    await expectReleased(itemId);
    expect(cycle.some(([, p]) => p.cause === 'plan_approval_gate')).toBe(false);
  });

  test('保護パスで承認待ち（同伴あり）→ 同伴の A が枠を離し、先頭 C は動いたまま', async () => {
    const cId = (await db.task.create({ data: { title: 'C', themeId, status: 'in-progress' } })).id;
    await db.workflowQueueItem.create({ data: { taskId: cId, themeId, status: 'running' } });
    await db.themeAutoRun.updateMany({
      where: { themeId },
      data: {
        currentTaskId: cId,
        companionTasksJson: JSON.stringify([{ taskId: aId, since: Date.now() }]),
      },
    });
    const itemId = await hold('plan_forbidden_change_hold', { protectedPaths: ['.husky/x'] });
    expect(await parkApprovalWait(db as never, { themeId, taskId: aId })).toBe('released');
    const row = await theme();
    expect(row.status).toBe('running');
    expect(row.currentTaskId).toBe(cId);
    expect(row.companionTasksJson ?? '[]').not.toContain(`"taskId":${aId}`);
    expect(parseParkResult((await itemOf(itemId)).result)?.kind).toBe('approval');
  });

  test('スキーマの禁止変更で承認待ち → 枠を離し、自動の選定除外を残さない', async () => {
    const itemId = await hold('plan_forbidden_change_hold', {
      schemaPaths: ['rapitas-backend/prisma/schema/workflow.prisma'],
    });
    await tick();
    await expectReleased(itemId);
    const a = await db.task.findUniqueOrThrow({ where: { id: aId } });
    expect(a.autoRunExcluded).toBe(false);
  });

  test('手動承認の設定で承認待ち → 枠を離す', async () => {
    await db.userSettings.create({ data: { autoApprovePlan: false } });
    await db.task.update({ where: { id: aId }, data: { autoApprovePlan: false } });
    const itemId = await hold('file_saved:plan');
    await tick();
    await expectReleased(itemId);
  });

  test('承認された → 順番待ちに戻り、選定が再確認の印を付けて取得する', async () => {
    const itemId = await hold('plan_growth_hold', { reason: 'replan_limit' });
    await tick();
    await setStatus('plan_approved');
    // Head B finished; the theme selects again.
    await db.workflowQueueItem.updateMany({
      where: { taskId: bId },
      data: { status: 'completed' },
    });
    await db.task.update({ where: { id: bId }, data: { status: 'done' } });
    const picked = await selectNextTask(db as never, themeId, 'priority', [], 0);
    expect(picked).toMatchObject({ found: true, taskId: aId });
    const item = await itemOf(itemId);
    expect(item.status).toBe('queued');
    expect(parseParkResult(item.result)).toBeNull();
    expect((await readRecheckMark(db as never, aId)).pending).toBe(true);
  });

  test('承認を却下された → plan_created のまま実装へ進まず、枠も持たない', async () => {
    const itemId = await hold('plan_growth_hold', { reason: 'replan_limit' });
    await tick();
    await db.workflowTransition.create({
      data: {
        taskId: aId,
        fromStatus: 'plan_created',
        toStatus: 'plan_created',
        actor: 'user',
        cause: 'manual_plan_rejected',
      },
    });
    const picked = await selectNextTask(db as never, themeId, 'priority', [bId], 0);
    expect(picked.found).toBe(false);
    expect(
      (picked as { rejected?: Array<{ taskId: number; reason: string }> }).rejected,
    ).toContainEqual(expect.objectContaining({ taskId: aId, reason: 'parked_still_held' }));
    expect((await db.task.findUniqueOrThrow({ where: { id: aId } })).workflowStatus).toBe(
      'plan_created',
    );
    expect(await tryDequeueCandidate(await itemOf(itemId), 3)).toBeNull();
    const row = await theme();
    expect(row.currentTaskId).not.toBe(aId);
    expect(row.companionTasksJson ?? '[]').not.toContain(`"taskId":${aId}`);
  });

  test.each([
    ['plan_created', 'running'],
    ['research_done', 'running'],
  ])('承認待ちでない計画の段階（%s・項目 %s）→ 今までどおり枠を持つ', async (wf, status) => {
    await setStatus(wf);
    const item = await db.workflowQueueItem.create({ data: { taskId: aId, themeId, status } });
    expect(
      await releaseAwaitingApprovalSlot(db as never, themeId, aId, 'priority', 1, new Map()),
    ).toBe(false);
    await tick();
    expect((await itemOf(item.id)).status).toBe(status);
    expect((await itemOf(item.id)).result).toBeNull();
    expect((await theme()).currentTaskId).toBe(aId);
    expect(selections).toEqual([]);
  });
});

describe('割り込み', () => {
  const crash = async () => {
    throw new Error('process died after the park');
  };

  test('割り込み1: park の後に落ちても、次の見回りで枠が返り B が選ばれる', async () => {
    const itemId = await hold('plan_growth_hold', { reason: 'replan_limit' });
    await expect(
      releaseAwaitingApprovalSlot(db as never, themeId, aId, 'priority', 1, new Map(), {
        afterPark: crash,
      }),
    ).rejects.toThrow('process died');
    expect(parseParkResult((await itemOf(itemId)).result)?.kind).toBe('approval');
    expect((await theme()).currentTaskId).toBe(aId);
    await tick();
    await expectReleased(itemId);
  });

  test('割り込み2: 落ちた後に承認されると、次の見回りで枠を持ったまま再開する', async () => {
    const itemId = await hold('plan_growth_hold', { reason: 'replan_limit' });
    await expect(
      parkApprovalWait(db as never, { themeId, taskId: aId }, { afterPark: crash }),
    ).rejects.toThrow('process died');
    await setStatus('plan_approved');
    expect(await parkApprovalWait(db as never, { themeId, taskId: aId })).toBe('unparked_in_slot');
    const item = await itemOf(itemId);
    expect(parseParkResult(item.result)).toBeNull();
    expect((await readRecheckMark(db as never, aId)).pending).toBe(true);
    expect((await theme()).currentTaskId).toBe(aId);
    expect(await tryDequeueCandidate(item, 3)).not.toBeNull();
  });

  test('割り込み3: park と解放の間に承認されても、枠は返り、選定が取得する', async () => {
    const itemId = await hold('plan_growth_hold', { reason: 'replan_limit' });
    expect(
      await parkApprovalWait(
        db as never,
        { themeId, taskId: aId },
        { afterPark: async () => void (await setStatus('plan_approved')) },
      ),
    ).toBe('released');
    expect((await theme()).currentTaskId).toBeNull();
    expect(parseParkResult((await itemOf(itemId)).result)?.kind).toBe('approval');
    const picked = await selectNextTask(db as never, themeId, 'priority', [], 0);
    expect(picked).toMatchObject({ found: true, taskId: aId });
    expect((await readRecheckMark(db as never, aId)).pending).toBe(true);
  });

  test('承認が park より先なら park しない（CAS が外れる）', async () => {
    const itemId = await hold('plan_growth_hold', { reason: 'replan_limit' });
    // syncQueueAfterPlanApproval moved the item first; the task is no longer plan_created.
    await db.workflowQueueItem.update({ where: { id: itemId }, data: { status: 'queued' } });
    await setStatus('plan_approved');
    expect(await parkApprovalWait(db as never, { themeId, taskId: aId })).toBe('not_waiting');
    expect((await itemOf(itemId)).result).toBeNull();
  });
});

describe('解放しない（今の経路に任せる）', () => {
  test('実行中のエージェントあり → in_flight', async () => {
    const itemId = await hold('plan_growth_hold', { reason: 'replan_limit' });
    const session = await db.agentSession.create({
      data: { config: { create: { taskId: aId } } } as never,
    });
    await db.agentExecution.create({
      data: { sessionId: session.id, command: 'x', status: 'running' } as never,
    });
    expect(await parkApprovalWait(db as never, { themeId, taskId: aId })).toBe('in_flight');
    expect((await itemOf(itemId)).status).toBe('waiting_approval');
  });

  test('印を書けない result → unparkable', async () => {
    const itemId = await hold('plan_growth_hold', { reason: 'replan_limit' });
    await db.workflowQueueItem.update({
      where: { id: itemId },
      data: { result: '{"ciRepair":{"attempt":1}}' },
    });
    expect(await parkApprovalWait(db as never, { themeId, taskId: aId })).toBe('unparkable');
    expect((await itemOf(itemId)).status).toBe('waiting_approval');
  });

  test('読み取りできない代役の prisma → unreadable', async () => {
    expect(await parkApprovalWait({ task: {} } as never, { themeId, taskId: aId })).toBe(
      'unreadable',
    );
  });
});
