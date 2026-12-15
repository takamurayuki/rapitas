/**
 * auto-run-advance-select.aging.test
 *
 * Task 1820, the real head path (selectAndEnqueueNextTask → reuse cache → selectNextTask →
 * reservation → enqueue) on a SQLite database: a high/urgent task that waited past the threshold is
 * enqueued before a task returning from a park; below the threshold the park goes first.
 * Run on its own: bun's mock.module is process-global.
 */
import { afterAll, afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PrismaClient } from '../../../generated/prisma-sqlite';
import { SQLITE_INIT_SQL } from '../../../src/generated/sqlite-init-sql';

const dir = mkdtempSync(join(tmpdir(), 'rapitas-aging-head-'));
const dbPath = join(dir, 'test.db');
const init = new Database(dbPath);
init.exec(SQLITE_INIT_SQL);
init.close();
const db = new PrismaClient({ datasources: { db: { url: `file:${dbPath}` } } });

mock.module('../../../config/database', () => ({ prisma: db }));
const config = await import('../../../config');
mock.module('../../../config', () => ({ ...config, prisma: db }));
mock.module('../../observability', () => ({ logCycleEvent: () => {} }));
const restartWait = await import('../../scheduling/auto-restart-merged-code/restart-wait');
mock.module('../../scheduling/auto-restart-merged-code/restart-wait', () => ({
  ...restartWait,
  isRestartWaitActive: () => false,
}));

// Plans the parallel filter reads for the peer's overlap judgement; edited per test.
const plans = new Map<number, string>();
const fileUtils = await import('../workflow-file-utils');
mock.module('../workflow-file-utils', () => ({
  ...fileUtils,
  readWorkflowFile: async (taskId: number) => plans.get(taskId) ?? null,
}));

const { selectAndEnqueueNextTask } = await import('./auto-run-advance-select');
const { WorkflowQueueService } = await import('../workflow-queue');
const { buildParkResult } = await import('./parallel/parked-mark');
const { releaseThemeSlot } = await import('./parallel/theme-active-set');
const aging = await import('./auto-run-wait-aging');
const { resetSelectionReuse } = await import('./selection-reuse/selection-reuse-cache');

const THRESHOLD = 2_700_000;
let now = 0;
const enqueued: number[] = [];
const queue = WorkflowQueueService.getInstance() as unknown as {
  enqueue: (item: { taskId: number }) => Promise<unknown>;
};
const realEnqueue = queue.enqueue;

afterAll(async () => {
  queue.enqueue = realEnqueue;
  await db.$disconnect();
  rmSync(dir, { recursive: true, force: true });
});
beforeEach(async () => {
  now = 1_000_000;
  enqueued.length = 0;
  plans.clear();
  queue.enqueue = async (item) => {
    enqueued.push(item.taskId);
  };
  aging.resetWaitAging(() => now);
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
afterEach(() => aging.resetWaitAging());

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

/** No task runs; A returns from a park (older), B waits (newer). */
async function seed(aPriority: string, bPriority: string, withPeer = false) {
  const { id: themeId } = await db.theme.create({
    data: { name: '昇格(head)', workingDirectory: '/repo/aging' },
  });
  const task = (title: string, priority: string) =>
    db.task.create({
      data: { themeId, title, status: 'in-progress', priority, workflowStatus: 'plan_approved' },
    });
  let peerId = 0;
  const a = await task('parked', aPriority);
  const b = await task('waiting', bPriority);
  await db.themeAutoRun.create({ data: { themeId, enabled: true, status: 'running' } });
  if (withPeer) {
    // Another theme of the same repository runs a task: the head is judged against it.
    const peerTheme = await db.theme.create({
      data: { name: '同じリポジトリ', workingDirectory: '/repo/aging' },
    });
    const peer = await task('peer', 'medium');
    await db.task.update({ where: { id: peer.id }, data: { themeId: peerTheme.id } });
    await db.themeAutoRun.create({
      data: { themeId: peerTheme.id, enabled: true, status: 'running', currentTaskId: peer.id },
    });
    plans.set(peer.id, '- `src/peer/p.ts`');
    plans.set(a.id, '- `src/parked/p.ts`');
    plans.set(b.id, '- `src/waiting/w.ts`');
    peerId = peer.id;
  }
  const aItem = await db.workflowQueueItem.create({
    data: { themeId, taskId: a.id, status: 'queued', result: park() },
  });
  /** One head pass; the slot is handed back and the park restored for the next pass. */
  const pass = async () => {
    enqueued.length = 0;
    await selectAndEnqueueNextTask(db as never, themeId, 'priority', 0, new Map());
    const picked = enqueued[0] ?? null;
    if (picked !== null) await releaseThemeSlot(db as never, themeId, picked, 'released');
    await db.themeAutoRun.updateMany({ where: { themeId }, data: { status: 'running' } });
    await db.workflowQueueItem.updateMany({
      where: { id: aItem.id },
      data: { result: park(), status: 'queued' },
    });
    return picked;
  };
  return { a, b, pass, peerId, themeId };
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
  { name: 'medium is never promoted', a: 'medium', b: 'medium', ms: THRESHOLD * 2, win: 'a' },
] as const;

for (const c of cases) {
  test(
    c.name,
    async () => {
      const s = await seed(c.a, c.b);
      await s.pass(); // starts the clock of every candidate
      now += c.ms;
      expect(await s.pass()).toBe(c.win === 'a' ? s.a.id : s.b.id);
    },
    15_000,
  );
}

test('refused by file_overlap the aged task leaves the slot to another; once free it starts first', async () => {
  const s = await seed('high', 'high', true);
  await s.pass(); // starts the clock of every candidate
  now += THRESHOLD;
  plans.set(s.b.id, '- `src/peer/p.ts`'); // overlaps the peer's running task
  expect(await s.pass()).toBe(s.a.id); // B is refused, the released park uses the slot
  plans.set(s.b.id, '- `src/waiting/w.ts`'); // the overlap is gone
  expect(await s.pass()).toBe(s.b.id); // B starts before the released park
}, 15_000);

test('below the threshold a refused high task changes nothing: the park goes first both times', async () => {
  const s = await seed('high', 'high', true);
  await s.pass();
  now += THRESHOLD - 1;
  plans.set(s.b.id, '- `src/peer/p.ts`');
  expect(await s.pass()).toBe(s.a.id);
  plans.set(s.b.id, '- `src/waiting/w.ts`');
  expect(await s.pass()).toBe(s.a.id);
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
