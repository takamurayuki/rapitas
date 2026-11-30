/**
 * workflow-handlers-resume-redispatch.sqlite.test
 *
 * Real-SQLite race tests for triggerRedispatchAfterResume (task 1629): another writer that
 * takes the theme's head slot (or stops/pauses the theme) while the resume is awaiting its
 * enqueue must not be overwritten by the resume's own head write.
 * Verifies only through DB rows so the same file reproduces the overwrite on the old code.
 */
import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PrismaClient } from '../../../generated/prisma-sqlite';
import { SQLITE_INIT_SQL } from '../../../src/generated/sqlite-init-sql';

const dir = mkdtempSync(join(tmpdir(), 'rapitas-redispatch-'));
const dbPath = join(dir, 'test.db');
const init = new Database(dbPath);
init.exec(SQLITE_INIT_SQL);
init.close();
const db = new PrismaClient({ datasources: { db: { url: `file:${dbPath}` } } });

const logger = { info() {}, debug() {}, warn() {}, error() {} };
mock.module('../../../config/database', () => ({
  prisma: db,
  ensureDatabaseConnection: async () => {},
}));
mock.module('../../../config/logger', () => ({
  getBackendLogFilePath: () => '/tmp/backend.log',
  logger,
  createLogger: () => logger,
}));
const realConfig = await import('../../../config');
mock.module('../../../config', () => ({ ...realConfig, prisma: db, createLogger: () => logger }));

let themeId = 0;
mock.module('../../../services/task/task-resolver', () => ({
  resolveTaskThemeId: async (id: number) => ({ id, themeId }),
}));

/** What another writer does while the resume awaits its enqueue; set per test. */
let interleave: () => Promise<void> = async () => {};
mock.module('../../../services/workflow/workflow-queue', () => ({
  WorkflowQueueService: {
    getInstance: () => ({
      enqueue: async ({ taskId, themeId: tid }: { taskId: number; themeId: number }) => {
        const item = await db.workflowQueueItem.create({
          data: { taskId, themeId: tid, status: 'queued', currentPhase: 'implement' },
        });
        await interleave();
        return item;
      },
      getMaxConcurrency: () => 1,
    }),
  },
}));
mock.module('../../../services/workflow/workflow-direct-slot', () => ({
  startWithDirectSlotIfPaused: async () => ({ status: 'deferred' }),
}));

const { writeThemeReservation } =
  await import('../../../services/workflow/auto-run/parallel/theme-active-set-reservation');
const { triggerRedispatchAfterResume } = await import('./workflow-handlers-resume-redispatch');

const HOUR_MS = 60 * 60 * 1000;
let answered = 0;
let ciTask = 0;

afterAll(async () => {
  await db.$disconnect();
  rmSync(dir, { recursive: true, force: true });
});

beforeEach(async () => {
  await db.workflowQueueItem.deleteMany();
  await db.themeAutoRun.deleteMany();
  await db.task.deleteMany();
  await db.theme.deleteMany();
  interleave = async () => {};
  const theme = await db.theme.create({
    data: { name: 't', isDevelopment: true, workingDirectory: '/x' },
  });
  themeId = theme.id;
  const mk = async (title: string) =>
    (await db.task.create({ data: { title, themeId, status: 'in-progress' } })).id;
  answered = await mk('answered');
  ciTask = await mk('ci-repair');
});

async function seedAutoRun(currentTaskId: number | null, extra: Record<string, unknown> = {}) {
  await db.themeAutoRun.create({
    data: { themeId, enabled: true, status: 'running', currentTaskId, ...extra },
  });
}

/** CI repair takes the head the same way the CI-repair path does. */
async function ciRepairTakesHead(): Promise<void> {
  const row = await db.themeAutoRun.findFirst({ where: { themeId } });
  if (!row) throw new Error('no auto-run row');
  const ok = await writeThemeReservation(db as never, row, [{ taskId: ciTask, since: Date.now() }]);
  expect(ok).toBe(true);
}

const readRow = () => db.themeAutoRun.findFirst({ where: { themeId } });
const answeredItems = () => db.workflowQueueItem.findMany({ where: { taskId: answered } });

describe('triggerRedispatchAfterResume — head slot taken while awaiting enqueue', () => {
  test('S1: 読んだとき空で、待ちの間に CI 修正が取った先頭を上書きしない', async () => {
    await seedAutoRun(null);
    interleave = ciRepairTakesHead;
    await triggerRedispatchAfterResume(answered);
    expect((await readRow())?.currentTaskId).toBe(ciTask);
    expect((await answeredItems()).map((i) => i.status)).toEqual(['queued']);
  });

  test('S2: 読んだとき回答タスクで、待ちの間に CI 修正が置き換えた先頭を上書きしない', async () => {
    await seedAutoRun(answered);
    interleave = ciRepairTakesHead;
    await triggerRedispatchAfterResume(answered);
    expect((await readRow())?.currentTaskId).toBe(ciTask);
  });

  test('S5: 待ちの間に停止されたテーマには書かない', async () => {
    await seedAutoRun(null);
    interleave = async () => {
      await db.themeAutoRun.updateMany({
        where: { themeId },
        data: { status: 'idle', enabled: false, currentTaskId: null },
      });
    };
    await triggerRedispatchAfterResume(answered);
    const row = await readRow();
    expect(row?.currentTaskId).toBeNull();
    expect(row?.enabled).toBe(false);
  });

  test('S6: 待ちの間に一時停止されたテーマには書かない', async () => {
    await seedAutoRun(null);
    interleave = async () => {
      await db.themeAutoRun.updateMany({ where: { themeId }, data: { status: 'paused_user' } });
    };
    await triggerRedispatchAfterResume(answered);
    expect((await readRow())?.currentTaskId).toBeNull();
  });
});

describe('triggerRedispatchAfterResume — no interleaving writer', () => {
  test('S3: 先頭が空なら回答タスクが入り、lastRunAt が入る', async () => {
    await seedAutoRun(null, { lastError: 'old' });
    const before = Date.now();
    await triggerRedispatchAfterResume(answered);
    const row = await readRow();
    expect(row?.currentTaskId).toBe(answered);
    expect(row?.lastRunAt?.getTime()).toBeGreaterThanOrEqual(before - 1000);
    expect(row?.lastError).toBeNull();
    expect((await answeredItems()).map((i) => i.status)).toEqual(['queued']);
  });

  test('S4: 先頭が回答タスクのままなら lastRunAt を更新し lastError を消す', async () => {
    const old = new Date(Date.now() - HOUR_MS);
    await seedAutoRun(answered, { lastRunAt: old, lastError: 'stale' });
    await triggerRedispatchAfterResume(answered);
    const row = await readRow();
    expect(row?.currentTaskId).toBe(answered);
    expect(row?.lastRunAt?.getTime()).toBeGreaterThan(old.getTime() + HOUR_MS / 2);
    expect(row?.lastError).toBeNull();
  });
});
