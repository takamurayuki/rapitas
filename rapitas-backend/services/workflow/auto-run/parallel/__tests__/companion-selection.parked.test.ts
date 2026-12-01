/**
 * companion-selection.parked.test
 *
 * Task 1600, the companion (2nd slot) selection on a real SQLite database: a
 * parked task whose wait still holds is passed over even when it ranks first,
 * and the next task that can progress takes the slot (before the fix the
 * parked task was selected again and its never-dispatched item held the slot).
 * When two selections race for a parked task whose wait ended, only one clears
 * its mark; the other gets zero rows and does not take it.
 * Run on its own: bun's mock.module is process-global.
 */
import { afterAll, beforeEach, expect, mock, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PrismaClient } from '../../../../../generated/prisma-sqlite';
import { SQLITE_INIT_SQL } from '../../../../../src/generated/sqlite-init-sql';

const dir = mkdtempSync(join(tmpdir(), 'rapitas-park-companion-'));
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
const { buildParkResult, isParkedResult } = await import('../parked-mark');

afterAll(async () => {
  await db.$disconnect();
  rmSync(dir, { recursive: true, force: true });
});

beforeEach(async () => {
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

const PLANS: Record<string, string> = {
  head: '- `src/head/h.ts`',
  parked: '- `src/parked/p.ts`',
  next: '- `src/next/c.ts`',
  other: '- `src/other/d.ts`',
};

/** Head H running; parked P (urgent) waiting on `peer`; C and D can progress. */
async function seed(peer: (h: number) => number) {
  const { id: themeId } = await db.theme.create({ data: { name: '2件目と保留' } });
  const task = (title: string, priority: string, status = 'in-progress') =>
    db.task.create({
      data: { themeId, title, status, priority, workflowStatus: 'plan_approved' },
    });
  const h = await task('head', 'medium');
  const p = await task('parked', 'urgent');
  const c = await task('next', 'high', 'todo');
  const d = await task('other', 'low', 'todo');
  await db.themeAutoRun.create({
    data: { themeId, enabled: true, status: 'running', currentTaskId: h.id },
  });
  await db.workflowQueueItem.create({
    data: { themeId, taskId: h.id, status: 'running', startedAt: new Date(1_000) },
  });
  const pItem = await db.workflowQueueItem.create({
    data: {
      themeId,
      taskId: p.id,
      status: 'queued',
      result: buildParkResult({
        kind: 'recheck',
        peerTaskIds: [peer(h.id)],
        peerPrNumbers: [],
        files: ['src/shared.ts'],
        since: new Date().toISOString(),
        until: null,
        reason: 'parallel re-check waits on the head',
      }),
    },
  });
  const titles = new Map([h, p, c, d].map((t) => [t.id, t.title]));
  const enqueued: number[] = [];
  const deps = {
    readPlan: async (id: number) => PLANS[titles.get(id) ?? ''] ?? null,
    importRelated: async () => false,
    enqueue: async (item: { taskId: number }) => {
      enqueued.push(item.taskId);
    },
  };
  return { themeId, h, p, c, d, pItem, deps, enqueued };
}

test('a parked task still waiting on the head is passed over; the next task takes the slot', async () => {
  const s = await seed((h) => h);
  const result = await selectCompanionTask(db as never, s.themeId, 'priority', s.deps);
  expect(result).toEqual({ selected: s.c.id });
  expect(s.enqueued).toEqual([s.c.id]);
  const item = await db.workflowQueueItem.findUniqueOrThrow({ where: { id: s.pItem.id } });
  expect(isParkedResult(item.result)).toBe(true);
  expect(item.status).toBe('queued');
}, 15_000);

test('two selections racing for a released parked task: only one clears the mark', async () => {
  const s = await seed(() => 999_999);
  const results = await Promise.all([
    selectCompanionTask(db as never, s.themeId, 'priority', s.deps),
    selectCompanionTask(db as never, s.themeId, 'priority', s.deps),
  ]);
  const picked = results.filter((r) => r.selected === s.p.id);
  expect(picked).toHaveLength(1);
  expect(s.enqueued.filter((id) => id === s.p.id)).toHaveLength(1);
  const item = await db.workflowQueueItem.findUniqueOrThrow({ where: { id: s.pItem.id } });
  expect(item.result).toBeNull();
  expect(
    await db.workflowTransition.count({
      where: { taskId: s.p.id, cause: 'parallel_recheck_pending' },
    }),
  ).toBeGreaterThanOrEqual(1);
}, 15_000);
