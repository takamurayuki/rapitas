/**
 * companion-selection.ci-repair-first.test
 *
 * Task 1600 on a real SQLite database: when a held companion gives its slot
 * back, the CI repair waiting in the queue takes that slot before any other
 * candidate (the CI repair admission of develop does the ordering; this shows
 * the parked slot really reaches it), and the parked item is not dispatched.
 * Before the park the slot stays taken and the repair cannot start. Once the
 * opponent leaves, the parked task is selected again and dispatched.
 * Run on its own: bun's mock.module is process-global.
 */
import { afterAll, beforeEach, expect, mock, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PrismaClient } from '../../../../../generated/prisma-sqlite';
import { SQLITE_INIT_SQL } from '../../../../../src/generated/sqlite-init-sql';

const dir = mkdtempSync(join(tmpdir(), 'rapitas-park-repair-'));
const dbPath = join(dir, 'test.db');
const init = new Database(dbPath);
init.exec(SQLITE_INIT_SQL);
init.close();
const db = new PrismaClient({ datasources: { db: { url: `file:${dbPath}` } } });

mock.module('../../../../../config/database', () => ({ prisma: db }));
const config = await import('../../../../../config');
mock.module('../../../../../config', () => ({ ...config, prisma: db }));
mock.module('../../../../observability', () => ({ logCycleEvent: () => {} }));
const restartWait = await import('../../../../scheduling/auto-restart-merged-code/restart-wait');
mock.module('../../../../scheduling/auto-restart-merged-code/restart-wait', () => ({
  ...restartWait,
  isRestartWaitActive: () => false,
}));

const { WorkflowQueueService } = await import('../../../workflow-queue');
const { parkAndReleaseSlot } = await import('../park-release');
const { selectCompanionTask } = await import('../companion-selection');
const { selectNextTask } = await import('../../auto-run-selection');
const { checkThemeRepairBeforeSelection, reserveNormalSelection } =
  await import('../../ci-wait/ci-repair-admission');
const queue = WorkflowQueueService.getInstance();

afterAll(async () => {
  await db.$disconnect();
  rmSync(dir, { recursive: true, force: true });
});

beforeEach(async () => {
  queue.setMaxConcurrency(2);
  await db.workflowQueueItem.deleteMany();
  await db.workflowTransition.deleteMany();
  await db.themeAutoRun.deleteMany();
  await db.task.deleteMany();
  await db.theme.deleteMany();
  await db.userSettings.deleteMany();
  await db.userSettings.create({
    data: { autoRunMaxConcurrency: 2, autoRunMaxConcurrencyPerTheme: 2 },
  });
});

/** Head H and companion P running; repair R and normal candidate C waiting. */
async function seed() {
  const { id: themeId } = await db.theme.create({ data: { name: '保留と CI 修正' } });
  const task = (title: string, priority = 'medium', status = 'in-progress') =>
    db.task.create({
      data: { themeId, title, status, priority, workflowStatus: 'plan_approved' },
    });
  const h = await task('実行中 H');
  const p = await task('保留される P');
  const r = await task('CI 修正 R');
  const c = await task('通常候補 C', 'urgent', 'todo');
  const run = await db.themeAutoRun.create({
    data: {
      themeId,
      enabled: true,
      status: 'running',
      currentTaskId: h.id,
      companionTasksJson: JSON.stringify([{ taskId: p.id, since: 1_000 }]),
    },
  });
  await db.workflowQueueItem.create({
    data: { themeId, taskId: h.id, status: 'running', startedAt: new Date(1_000) },
  });
  const pItem = await db.workflowQueueItem.create({
    data: { themeId, taskId: p.id, status: 'running', startedAt: new Date(1_500) },
  });
  const transition = await db.workflowTransition.create({
    data: {
      taskId: r.id,
      actor: 'system',
      cause: 'ci_repair',
      toStatus: 'plan_approved',
      metadata: '{"attempt":1}',
    },
  });
  const repair = await db.workflowQueueItem.create({
    data: {
      themeId,
      taskId: r.id,
      priority: 60,
      currentPhase: 'plan_approved',
      queuedAt: new Date(3_000),
      result: JSON.stringify({
        ciRepairAdmission: { transitionId: transition.id, attempt: 1, state: 'pending' },
      }),
    },
  });
  return { themeId, run, h, p, r, c, pItem, repair };
}

const park = (s: Awaited<ReturnType<typeof seed>>) =>
  parkAndReleaseSlot(
    db as never,
    {
      taskId: s.p.id,
      themeId: s.themeId,
      itemId: s.pItem.id,
      workflowStatus: 'plan_approved',
      mark: {
        kind: 'recheck',
        peerTaskIds: [s.h.id],
        peerPrNumbers: [],
        files: ['src/shared.ts'],
        since: new Date().toISOString(),
        until: null,
        reason: 'parallel re-check waits on H',
      },
      fromStatuses: ['running'],
    },
    { afterRelease: () => {} },
  );

const companions = async (themeId: number) =>
  JSON.parse(
    (await db.themeAutoRun.findFirstOrThrow({ where: { themeId } })).companionTasksJson ?? '[]',
  ).map((c: { taskId: number }) => c.taskId);

test('before the park the held companion keeps the slot and the repair cannot start', async () => {
  const s = await seed();
  expect(await queue.dequeue()).toBeNull();
  expect(await companions(s.themeId)).toEqual([s.p.id]);
}, 15_000);

test('the slot a held companion gives back goes to the waiting CI repair first', async () => {
  const s = await seed();
  expect(await park(s)).toBe('parked');
  // The normal candidate (urgent) is not selected while the repair waits.
  expect(await selectCompanionTask(db as never, s.themeId, 'priority')).toMatchObject({
    selected: null,
    reason: 'ci_repair',
  });
  const picked = await queue.dequeue();
  expect(picked?.id).toBe(s.repair.id);
  expect(await companions(s.themeId)).toEqual([s.r.id]);
  // The parked item is neither dispatched nor cancelled, and P's states are unchanged.
  expect(await queue.dequeue()).toBeNull();
  expect(await db.workflowQueueItem.findUniqueOrThrow({ where: { id: s.pItem.id } })).toMatchObject(
    { status: 'queued' },
  );
  expect(await db.task.findUniqueOrThrow({ where: { id: s.p.id } })).toMatchObject({
    status: 'in-progress',
    workflowStatus: 'plan_approved',
  });
  expect(await db.workflowQueueItem.count({ where: { taskId: s.c.id } })).toBe(0);
}, 15_000);

test('a held head gives its slot back and the repair takes the head slot first', async () => {
  const s = await seed();
  // P is not part of this case: the head H alone runs and is held.
  await db.workflowQueueItem.delete({ where: { id: s.pItem.id } });
  await db.themeAutoRun.update({ where: { id: s.run.id }, data: { companionTasksJson: '[]' } });
  const hItem = await db.workflowQueueItem.findFirstOrThrow({ where: { taskId: s.h.id } });
  const parked = await parkAndReleaseSlot(
    db as never,
    {
      taskId: s.h.id,
      themeId: s.themeId,
      itemId: hItem.id,
      workflowStatus: 'plan_approved',
      mark: {
        kind: 'overlap',
        peerTaskIds: [],
        peerPrNumbers: [900],
        files: ['src/shared.ts'],
        since: new Date().toISOString(),
        until: null,
        reason: 'open auto-PR #900 still changes src/shared.ts',
      },
      fromStatuses: ['running'],
    },
    { afterRelease: () => {} },
  );
  expect(parked).toBe('parked');
  // The head selection starts with this check and selects nothing while it is true.
  expect(await checkThemeRepairBeforeSelection(db as never, s.themeId)).toBe(true);
  expect((await queue.dequeue())?.id).toBe(s.repair.id);
  const run = await db.themeAutoRun.findFirstOrThrow({ where: { themeId: s.themeId } });
  expect([run.currentTaskId, ...(await companions(s.themeId))]).toContain(s.r.id);
  expect(await queue.dequeue()).toBeNull();
}, 15_000);

test('once the opponent leaves, the parked task is selected again and dispatched', async () => {
  const s = await seed();
  await db.workflowQueueItem.delete({ where: { id: s.repair.id } });
  expect(await park(s)).toBe('parked');
  // H finishes: its item completes and it leaves the head slot.
  await db.workflowQueueItem.updateMany({
    where: { taskId: s.h.id },
    data: { status: 'completed' },
  });
  await db.task.update({ where: { id: s.h.id }, data: { status: 'done' } });
  await db.themeAutoRun.update({ where: { id: s.run.id }, data: { currentTaskId: null } });
  await db.task.update({ where: { id: s.c.id }, data: { status: 'blocked' } });

  const result = await selectNextTask(db as never, s.themeId, 'priority', [], 0);
  expect(result).toMatchObject({ found: true, taskId: s.p.id });
  expect(await reserveNormalSelection(db as never, s.themeId, s.p.id, false)).toBe(true);
  const picked = await queue.dequeue();
  expect(picked?.id).toBe(s.pItem.id);
  expect(await db.task.findUniqueOrThrow({ where: { id: s.p.id } })).toMatchObject({
    status: 'in-progress',
    workflowStatus: 'plan_approved',
  });
  expect(
    await db.workflowTransition.count({
      where: { taskId: s.p.id, cause: 'parallel_recheck_pending' },
    }),
  ).toBe(1);
}, 15_000);
