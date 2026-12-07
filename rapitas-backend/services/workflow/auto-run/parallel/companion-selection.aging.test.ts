/**
 * companion-selection.aging.test
 *
 * Task 1820, the real companion path (selectCompanionTask → reuse cache → selectNextTask →
 * reservation → enqueue) on a SQLite database: an urgent/high task that waited past the threshold
 * is enqueued before a task returning from a park; below the threshold the park goes first; a
 * refused aged task leaves the slot to another task and starts first once the overlap is gone.
 * Run on its own: bun's mock.module is process-global.
 */
import { afterAll, afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PrismaClient } from '../../../../generated/prisma-sqlite';
import { SQLITE_INIT_SQL } from '../../../../src/generated/sqlite-init-sql';

const dir = mkdtempSync(join(tmpdir(), 'rapitas-aging-companion-'));
const dbPath = join(dir, 'test.db');
const init = new Database(dbPath);
init.exec(SQLITE_INIT_SQL);
init.close();
const db = new PrismaClient({ datasources: { db: { url: `file:${dbPath}` } } });

mock.module('../../../../config/database', () => ({ prisma: db }));
const config = await import('../../../../config');
mock.module('../../../../config', () => ({ ...config, prisma: db }));
mock.module('../../../observability', () => ({ logCycleEvent: () => {} }));
const restartWait = await import('../../../scheduling/auto-restart-merged-code/restart-wait');
mock.module('../../../scheduling/auto-restart-merged-code/restart-wait', () => ({
  ...restartWait,
  isRestartWaitActive: () => false,
}));

const { selectCompanionTask } = await import('./companion-selection');
const { releaseThemeSlot } = await import('./theme-active-set');
const { buildParkResult } = await import('./parked-mark');
const aging = await import('../auto-run-wait-aging');
const { resetSelectionReuse } = await import('../selection-reuse/selection-reuse-cache');

const THRESHOLD = 2_700_000;
let now = 0;
let events: Array<Record<string, unknown>> = [];

afterAll(async () => {
  await db.$disconnect();
  rmSync(dir, { recursive: true, force: true });
});
beforeEach(async () => {
  now = 1_000_000;
  events = [];
  aging.resetWaitAging(() => now);
  aging.setAgingEmit((f) => events.push(f));
  resetSelectionReuse();
  for (const m of [
    db.taskDependency,
    db.workflowQueueItem,
    db.workflowTransition,
    db.themeAutoRun,
    db.task,
    db.theme,
    db.userSettings,
  ]) {
    await (m as { deleteMany: () => Promise<unknown> }).deleteMany();
  }
  await db.userSettings.create({
    data: { autoRunMaxConcurrency: 3, autoRunMaxConcurrencyPerTheme: 2 },
  });
});
afterEach(() => {
  aging.resetWaitAging();
  aging.setAgingEmit();
});

const park = () =>
  buildParkResult({
    kind: 'recheck',
    peerTaskIds: [999_999],
    peerPrNumbers: [],
    files: ['src/shared.ts'],
    since: new Date(0).toISOString(),
    until: null,
    reason: 'released: the opponent left',
  });

/** Head H runs; A returns from a park (older); B waits (newer). */
async function seed(aPriority: string, bPriority: string) {
  const { id: themeId } = await db.theme.create({ data: { name: '昇格' } });
  const task = (title: string, priority: string) =>
    db.task.create({
      data: { themeId, title, status: 'in-progress', priority, workflowStatus: 'plan_approved' },
    });
  const h = await task('head', 'medium');
  const a = await task('parked', aPriority);
  const b = await task('waiting', bPriority);
  await db.themeAutoRun.create({
    data: { themeId, enabled: true, status: 'running', currentTaskId: h.id },
  });
  await db.workflowQueueItem.create({
    data: { themeId, taskId: h.id, status: 'running', startedAt: new Date(1_000) },
  });
  const aItem = await db.workflowQueueItem.create({
    data: { themeId, taskId: a.id, status: 'queued', result: park() },
  });
  const plans: Record<number, string> = {
    [h.id]: '- `src/head/h.ts`',
    [a.id]: '- `src/parked/p.ts`',
    [b.id]: '- `src/waiting/w.ts`',
  };
  const enqueued: number[] = [];
  const deps = {
    readPlan: async (id: number) => plans[id] ?? null,
    importRelated: async () => false,
    enqueue: async (item: { taskId: number }) => {
      enqueued.push(item.taskId);
    },
  };
  /** One companion pass; the slot is handed back and the park restored for the next pass. */
  const pass = async () => {
    const r = await selectCompanionTask(db as never, themeId, 'priority', deps);
    if (r.selected !== null) await releaseThemeSlot(db as never, themeId, r.selected, 'released');
    await db.workflowQueueItem.updateMany({
      where: { id: aItem.id },
      data: { result: park(), status: 'queued' },
    });
    return r.selected;
  };
  return { h, a, b, plans, pass, enqueued, themeId };
}

const cases = [
  {
    name: 'high past the threshold beats the released park',
    a: 'high',
    b: 'high',
    ms: THRESHOLD,
    win: 'b',
  },
  {
    name: 'high past the threshold beats an urgent released park',
    a: 'urgent',
    b: 'high',
    ms: THRESHOLD,
    win: 'b',
  },
  {
    name: 'high one ms before the threshold: the park still goes first',
    a: 'high',
    b: 'high',
    ms: THRESHOLD - 1,
    win: 'a',
  },
  { name: 'medium is never promoted', a: 'medium', b: 'medium', ms: THRESHOLD * 2, win: 'a' },
  {
    name: 'urgent past the threshold beats an urgent released park',
    a: 'urgent',
    b: 'urgent',
    ms: THRESHOLD,
    win: 'b',
  },
  {
    name: 'urgent one ms before the threshold: the park still goes first',
    a: 'urgent',
    b: 'urgent',
    ms: THRESHOLD - 1,
    win: 'a',
  },
] as const;

for (const c of cases) {
  test(
    c.name,
    async () => {
      const s = await seed(c.a, c.b);
      await s.pass(); // starts the clock of every candidate
      now += c.ms;
      s.enqueued.length = 0;
      expect(await s.pass()).toBe(c.win === 'a' ? s.a.id : s.b.id);
      expect(s.enqueued).toEqual([c.win === 'a' ? s.a.id : s.b.id]);
    },
    15_000,
  );
}

test('refused by file_overlap the aged task leaves the slot to another; once free it starts first', async () => {
  const s = await seed('high', 'high');
  s.plans[s.b.id] = '- `src/head/h.ts`'; // overlaps the running head
  await s.pass();
  now += THRESHOLD;
  s.enqueued.length = 0;
  expect(await s.pass()).toBe(s.a.id); // B is refused, A uses the slot
  expect(events).toContainEqual(
    expect.objectContaining({ cause: 'aged_not_started', task: s.b.id, reason: 'file_overlap' }),
  );
  s.plans[s.b.id] = '- `src/waiting/w.ts`'; // the overlap is gone
  s.enqueued.length = 0;
  expect(await s.pass()).toBe(s.b.id);
  expect(s.enqueued).toEqual([s.b.id]);
}, 15_000);

test('a park that has itself aged does not outrank an aged waiter', async () => {
  const s = await seed('urgent', 'high');
  // Both clocks start now; neither task was chosen before, so both are aged together.
  aging.noteCandidatesSeen(s.themeId, [
    { id: s.a.id, priority: 'urgent' },
    { id: s.b.id, priority: 'high' },
  ]);
  now += THRESHOLD;
  expect(await s.pass()).toBe(s.b.id);
}, 15_000);
