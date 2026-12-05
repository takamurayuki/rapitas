/**
 * queue-dequeue-order.sqlite.test
 *
 * Task 1788: a high-priority task that came back from a question or an approval
 * wait must take the next free runner slot before an older low-priority item.
 * Goes through the real WorkflowQueueService.dequeue() on a real SQLite queue.
 */
import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PrismaClient } from '../../generated/prisma-sqlite';
import { SQLITE_INIT_SQL } from '../../src/generated/sqlite-init-sql';

const dir = mkdtempSync(join(tmpdir(), 'rapitas-dequeue-order-'));
const dbPath = join(dir, 'test.db');
const init = new Database(dbPath);
init.exec(SQLITE_INIT_SQL);
init.close();
const db = new PrismaClient({
  datasources: { db: { url: `file:${dbPath}` } },
  transactionOptions: { maxWait: 15_000, timeout: 20_000 },
});

mock.module('../../config/database', () => ({ prisma: db }));
const config = await import('../../config');
mock.module('../../config', () => ({ ...config, prisma: db }));
mock.module('../observability', () => ({ logCycleEvent: () => {} }));
mock.module('./queue-provider-gate', () => ({
  hasUsableProvider: async () => true,
  isProviderOutageFailure: () => false,
}));
const restartWait = await import('../scheduling/auto-restart-merged-code/restart-wait');
mock.module('../scheduling/auto-restart-merged-code/restart-wait', () => ({
  ...restartWait,
  isRestartWaitActive: () => false,
}));

// The auto-run limit must also allow two, or the theme's capacity check refuses the free slot.
const originalLimit = process.env.AUTO_RUN_GLOBAL_MAX_CONCURRENCY;
process.env.AUTO_RUN_GLOBAL_MAX_CONCURRENCY = '2';

const { WorkflowQueueService } = await import('./workflow-queue');
const queue = WorkflowQueueService.getInstance();

const OLDER = new Date('2026-12-05T01:00:00.000Z');
const NEWER = new Date('2026-12-05T02:00:00.000Z');

let themeId = 0;

afterAll(async () => {
  if (originalLimit === undefined) delete process.env.AUTO_RUN_GLOBAL_MAX_CONCURRENCY;
  else process.env.AUTO_RUN_GLOBAL_MAX_CONCURRENCY = originalLimit;
  await db.$disconnect();
  rmSync(dir, { recursive: true, force: true });
});

beforeEach(async () => {
  await db.workflowQueueItem.deleteMany();
  await db.themeAutoRun.deleteMany();
  await db.task.deleteMany();
  await db.theme.deleteMany();
  themeId = (await db.theme.create({ data: { name: 't', workingDirectory: dir } })).id;
  await db.themeAutoRun.create({ data: { themeId, enabled: true, status: 'running' } });
  // One of two runner slots is taken, so exactly one is free.
  queue.setMaxConcurrency(2);
  // Themeless on purpose: it fills a runner slot without using the theme's own auto-run capacity.
  const busy = await db.task.create({ data: { title: 'busy', status: 'in-progress' } });
  await db.workflowQueueItem.create({
    data: { taskId: busy.id, status: 'running', currentPhase: 'draft' },
  });
}, 30_000);

async function mkTask(priority: string): Promise<number> {
  const task = await db.task.create({
    data: { themeId, title: priority, priority, status: 'in-progress', workflowStatus: 'draft' },
  });
  return task.id;
}

async function mkItem(taskId: number, queuedAt: Date, priority = 50): Promise<void> {
  await db.workflowQueueItem.create({
    data: {
      taskId,
      themeId,
      queuedAt,
      status: 'queued',
      priority,
      currentPhase: 'draft',
    },
  });
}

describe('dequeue order', () => {
  test('(a) 古い low より後から並んだ high が先に出る', async () => {
    const low = await mkTask('low');
    const high = await mkTask('high');
    await mkItem(low, OLDER);
    await mkItem(high, NEWER);
    expect((await queue.dequeue())?.taskId).toBe(high);
    // The free slot is gone: the low one keeps waiting.
    expect(await queue.dequeue()).toBeNull();
  }, 30_000);

  test('(b) 同じ優先度では queuedAt が古い項目が出る', async () => {
    const newer = await mkTask('high');
    const older = await mkTask('high');
    await mkItem(newer, NEWER);
    await mkItem(older, OLDER);
    expect((await queue.dequeue())?.taskId).toBe(older);
  }, 30_000);

  test('(d) CI 修正の予約優先度 60 はタスク優先度より先に出る', async () => {
    const urgent = await mkTask('urgent');
    const repair = await mkTask('low');
    await mkItem(urgent, OLDER);
    await mkItem(repair, NEWER, 60);
    expect((await queue.dequeue())?.taskId).toBe(repair);
  }, 30_000);
});
