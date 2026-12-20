/**
 * planning-active-selection.test
 *
 * Task 2052, the companion selection on a real SQLite database: a candidate
 * with a plan starts next to a task that is still researching, the researching
 * task receives a re-check mark, and it waits if its later plan overlaps.
 * The real pair rules run; only the plan files and the queue are stubbed.
 *
 * Run on its own: bun's mock.module is process-global.
 */
import { afterAll, beforeEach, expect, mock, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PrismaClient } from '../../../../../generated/prisma-sqlite';
import { SQLITE_INIT_SQL } from '../../../../../src/generated/sqlite-init-sql';

const dir = mkdtempSync(join(tmpdir(), 'rapitas-planning-active-'));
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

const { selectCompanionTask } = await import('../companion-selection');
const { buildParallelFilter } = await import('../parallel-filter');
const { guardParallelRecheck } = await import('../recheck/recheck-gate');
const { readRecheckMark, writePendingMark } = await import('../recheck/recheck-state');
const { buildParkResult } = await import('../parked-mark');
const { setAnsweredEmit } = await import('../../answered-resume-priority');
const { readSelectionFingerprint } = await import('../../selection-reuse/selection-fingerprint');

const SHARED = '- `src/shared/s.ts`';
const emitted: Array<Record<string, unknown>> = [];

afterAll(async () => {
  setAnsweredEmit();
  await db.$disconnect();
  rmSync(dir, { recursive: true, force: true });
});

beforeEach(async () => {
  emitted.length = 0;
  setAnsweredEmit((fields) => emitted.push(fields));
  await db.workflowQueueItem.deleteMany();
  await db.workflowTransition.deleteMany();
  await db.themeAutoRun.deleteMany();
  await db.task.deleteMany();
  await db.theme.deleteMany();
  await db.userSettings.deleteMany();
  await db.userSettings.create({
    data: { autoRunMaxConcurrency: 3, autoRunMaxConcurrencyPerTheme: 2 },
  });
});

/** Head A still researching with no plan; one candidate C with a plan. */
async function seed() {
  const { id: themeId } = await db.theme.create({ data: { name: '調査中の隣' } });
  const task = (title: string, data: Record<string, unknown>) =>
    db.task.create({ data: { themeId, title, status: 'todo', priority: 'medium', ...data } });
  const a = await task('researching', { status: 'in-progress', workflowStatus: 'research_done' });
  const c = await task('planned', { workflowStatus: 'plan_approved' });
  await db.themeAutoRun.create({
    data: { themeId, enabled: true, status: 'running', currentTaskId: a.id },
  });
  await db.workflowQueueItem.create({
    data: { themeId, taskId: a.id, status: 'running', startedAt: new Date(1_000) },
  });
  const plans = new Map<number, string>([[c.id, SHARED]]);
  const enqueued: number[] = [];
  const deps = {
    readPlan: async (id: number) => plans.get(id) ?? null,
    importRelated: async () => false,
    enqueue: async (item: { taskId: number }) => {
      enqueued.push(item.taskId);
    },
  };
  return { themeId, a, c, task, plans, enqueued, deps };
}

test('answered task starts next to researching task', async () => {
  const s = await seed();
  await db.workflowQueueItem.create({
    data: {
      themeId: s.themeId,
      taskId: s.c.id,
      status: 'queued',
      result: buildParkResult({
        kind: 'decision',
        peerTaskIds: [],
        peerPrNumbers: [],
        files: [],
        since: new Date().toISOString(),
        until: null,
        reason: '回答待ち',
      }),
    },
  });
  await s.task('untouched', { priority: 'urgent' });
  // The entry itself: the filter reads the running task's stage and hands it to judgePair.
  const judge = () =>
    buildParallelFilter(
      db as never,
      [{ taskId: s.a.id, sameTheme: true }],
      null,
      s.deps,
    )({
      id: s.c.id,
      status: 'todo',
    });
  expect(await judge()).toEqual({ ok: true });
  // A lightweight task at research_done is implementing, so the filter must read the mode too.
  await db.task.update({ where: { id: s.a.id }, data: { workflowMode: 'lightweight' } });
  expect(await judge()).toMatchObject({ ok: false, reason: 'active_plan_missing' });
  await db.task.update({ where: { id: s.a.id }, data: { workflowMode: 'standard' } });
  const result = await selectCompanionTask(db as never, s.themeId, 'priority', s.deps);
  expect(result).toEqual({ selected: s.c.id });
  expect(emitted.filter((e) => e.cause === 'answered_not_started')).toEqual([]);
}, 15_000);

test('researching opponent gets planning_active mark', async () => {
  const s = await seed();
  expect(await selectCompanionTask(db as never, s.themeId, 'priority', s.deps)).toEqual({
    selected: s.c.id,
  });
  const marks = await db.workflowTransition.findMany({
    where: { taskId: s.a.id, cause: 'parallel_recheck_pending' },
  });
  expect(marks).toHaveLength(1);
  expect(JSON.parse(marks[0]!.metadata!)).toMatchObject({ reason: 'planning_active' });

  // A plans afterwards, on the same file: it is the side that waits.
  s.plans.set(s.a.id, SHARED);
  await db.task.update({ where: { id: s.a.id }, data: { workflowStatus: 'plan_approved' } });
  const outcome = await guardParallelRecheck(
    s.a.id,
    { role: 'implementer', nextStatus: 'in_progress' } as never,
    { themeId: s.themeId, theme: { workingDirectory: null } },
    'plan_approved' as never,
    'standard',
    {
      getPrisma: async () => db,
      readArtifact: async (id, type) => (type === 'plan' ? (s.plans.get(id) ?? null) : null),
      enqueue: async () => ({}),
      syncApproval: async () => ({}),
    },
  );
  expect(outcome).toMatchObject({ done: true });
  const held = await db.workflowTransition.findFirstOrThrow({
    where: { taskId: s.a.id, cause: 'parallel_recheck_held' },
  });
  expect(JSON.parse(held.metadata!)).toMatchObject({ reason: 'file_overlap' });
}, 15_000);

test('opponent advanced during mark', async () => {
  const s = await seed();
  const result = await selectCompanionTask(db as never, s.themeId, 'priority', {
    ...s.deps,
    writeRecheckMark: async (input) => {
      await writePendingMark(db, input);
      await db.task.update({ where: { id: s.a.id }, data: { workflowStatus: 'plan_approved' } });
    },
  });
  expect(result).toEqual({ selected: null, reason: 'recheck_mark_failed' });
  expect(s.enqueued).toEqual([]);
  expect((await readRecheckMark(db, s.a.id)).pending).toBe(false);
}, 15_000);

test('opponent mark write failure', async () => {
  const s = await seed();
  const result = await selectCompanionTask(db as never, s.themeId, 'priority', {
    ...s.deps,
    writeRecheckMark: async () => {
      throw new Error('db down');
    },
  });
  expect(result).toEqual({ selected: null, reason: 'recheck_mark_failed' });
  expect(s.enqueued).toEqual([]);
  const slot = await db.themeAutoRun.findFirstOrThrow({ where: { themeId: s.themeId } });
  expect(slot.companionTasksJson).toBeNull();
}, 15_000);

test('mode change invalidates reused refusal', async () => {
  const s = await seed();
  const key = async () =>
    (
      await readSelectionFingerprint(db as never, {
        themeId: s.themeId,
        role: 'companion',
        order: 'priority',
        skipIds: [s.a.id],
        globalActive: 1,
        successRate: null,
        opponents: [{ taskId: s.a.id, sameTheme: true }],
        cwd: null,
        scope: undefined,
      })
    ).key;
  // updatedAt is pinned so only the mode itself can change the fingerprint.
  const pinned = new Date(1_000);
  const setMode = (id: number, workflowMode: string) =>
    db.task.update({ where: { id }, data: { workflowMode, updatedAt: pinned } });
  await setMode(s.a.id, 'standard');
  await setMode(s.c.id, 'standard');
  const before = await key();
  await setMode(s.a.id, 'lightweight');
  const opponentChanged = await key();
  expect(opponentChanged).not.toBe(before);
  await setMode(s.c.id, 'lightweight');
  expect(await key()).not.toBe(opponentChanged);
}, 15_000);
