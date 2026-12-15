/**
 * workflow-handlers-resume-redispatch.busy-head.sqlite.test
 *
 * Task 1788: answering a question while the theme head runs ANOTHER task must
 * still leave exactly one queue item for the answered task (parked, so it is
 * neither dispatched nor counted), and the existing selection / scheduler-tick
 * paths must be able to lift that mark. Real WorkflowQueueService, real SQLite.
 */
import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PrismaClient as PostgresClient } from '../../../generated/prisma-postgres';
import { PrismaClient } from '../../../generated/prisma-sqlite';
import { SQLITE_INIT_SQL } from '../../../src/generated/sqlite-init-sql';

const dir = mkdtempSync(join(tmpdir(), 'rapitas-busy-head-'));
const dbPath = join(dir, 'test.db');
const init = new Database(dbPath);
init.exec(SQLITE_INIT_SQL);
init.close();
const db = new PrismaClient({
  datasources: { db: { url: `file:${dbPath}` } },
  transactionOptions: { maxWait: 15_000, timeout: 20_000 },
});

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
mock.module('../../../services/observability', () => ({ logCycleEvent: () => {} }));
mock.module('../../../services/workflow/queue-provider-gate', () => ({
  hasUsableProvider: async () => true,
  isProviderOutageFailure: () => false,
}));
const lifecycle = await import('../../../services/workflow/auto-run/auto-run-lifecycle');
mock.module('../../../services/workflow/auto-run/auto-run-lifecycle', () => ({
  ...lifecycle,
  broadcastAutoRunUpdateImpl: () => {},
}));

const { triggerRedispatchAfterResume } = await import('./workflow-handlers-resume-redispatch');
const { WorkflowQueueService } = await import('../../../services/workflow/workflow-queue');
const { selectNextTask } = await import('../../../services/workflow/auto-run/auto-run-selection');
const { releaseAwaitingDecisionSlot } =
  await import('../../../services/workflow/auto-run/auto-run-release-awaiting-decision');
const { writeThemeReservation } =
  await import('../../../services/workflow/auto-run/parallel/theme-active-set-reservation');
const queue = WorkflowQueueService.getInstance();
const pg = db as unknown as PostgresClient;

let themeId = 0;
let answered = 0;
let busy = 0;

afterAll(async () => {
  await db.$disconnect();
  rmSync(dir, { recursive: true, force: true });
});

beforeEach(async () => {
  queue.setMaxConcurrency(2);
  await db.workflowQueueItem.deleteMany();
  await db.themeAutoRun.deleteMany();
  await db.task.deleteMany();
  await db.theme.deleteMany();
  themeId = (
    await db.theme.create({ data: { name: 't', isDevelopment: true, workingDirectory: dir } })
  ).id;
  answered = await mkTask('answered', 'high');
  busy = await mkTask('busy', 'medium');
  await db.themeAutoRun.create({
    data: { themeId, enabled: true, status: 'running', currentTaskId: busy },
  });
}, 30_000);

async function mkTask(
  title: string,
  priority: string,
  extra: Record<string, unknown> = {},
): Promise<number> {
  const task = await db.task.create({
    data: {
      themeId,
      title,
      priority,
      status: 'in-progress',
      workflowStatus: 'draft',
      ...extra,
    },
  });
  return task.id;
}

const items = (taskId = answered) => db.workflowQueueItem.findMany({ where: { taskId } });
const readRow = () => db.themeAutoRun.findFirstOrThrow({ where: { themeId } });

describe('triggerRedispatchAfterResume — head busy with another task', () => {
  test('(c) 待機印付きの項目が1件だけでき、先頭は変わらない', async () => {
    const before = await readRow();
    await triggerRedispatchAfterResume(answered);

    const rows = await items();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: 'queued', themeId, priority: 50 });
    expect(JSON.parse(rows[0]!.result ?? '{}')).toMatchObject({
      parked: { kind: 'decision', reason: 'answered — waiting for a theme slot', until: null },
    });
    const after = await readRow();
    expect(after.currentTaskId).toBe(busy);
    expect(after.lastRunAt).toEqual(before.lastRunAt);
    // Parked: the runner never starts it without a theme slot.
    expect(await queue.dequeue()).toBeNull();
  }, 30_000);

  test('2回回答しても項目は1件のまま', async () => {
    await triggerRedispatchAfterResume(answered);
    await triggerRedispatchAfterResume(answered);
    expect(await items()).toHaveLength(1);
  }, 30_000);

  test('開いた項目が既にあるタスクは増やさず、その項目を書き換えない', async () => {
    await db.workflowQueueItem.create({
      data: { taskId: answered, themeId, status: 'waiting_approval', currentPhase: 'draft' },
    });
    await triggerRedispatchAfterResume(answered);
    const rows = await items();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: 'waiting_approval', result: null });
  }, 30_000);

  test('一時停止したテーマには作らない', async () => {
    await db.themeAutoRun.updateMany({ where: { themeId }, data: { status: 'paused_user' } });
    await triggerRedispatchAfterResume(answered);
    expect(await items()).toHaveLength(0);
  }, 30_000);

  test.each([
    ['サブタスク', 'parent'],
    ['自動実行の対象外', { autoRunExcluded: true }],
    ['ワークフロー無効', { workflowDisabled: true }],
    ['blocked', { status: 'blocked' }],
    ['完了処理中', { workflowStatus: 'verify_done' }],
    ['質問の回答待ち', { status: 'todo', workflowStatus: 'awaiting_question' }],
  ] as const)(
    '選定が選べないタスク（%s）には作らない',
    async (_label, patch) => {
      const data = patch === 'parent' ? { parentId: busy } : patch;
      await db.task.update({ where: { id: answered }, data });
      await triggerRedispatchAfterResume(answered);
      expect(await items()).toHaveLength(0);
    },
    30_000,
  );

  test('先頭が空いた後の選定が回答タスクを選び、印を解く', async () => {
    await triggerRedispatchAfterResume(answered);
    await db.themeAutoRun.updateMany({ where: { themeId }, data: { currentTaskId: null } });
    await db.task.update({ where: { id: busy }, data: { status: 'done' } });
    await mkTask('low', 'low', { status: 'todo' });

    const selected = await selectNextTask(pg, themeId, 'priority', [], 0);

    expect(selected).toMatchObject({ found: true, taskId: answered });
    expect((await items())[0]?.result ?? null).toBeNull();
  }, 30_000);

  test('回答タスクが同伴枠を持つときは、見回りが印を解く', async () => {
    await triggerRedispatchAfterResume(answered);
    const row = await db.themeAutoRun.findFirstOrThrow({ where: { themeId } });
    expect(
      await writeThemeReservation(db as never, row, [{ taskId: answered, since: Date.now() }]),
    ).toBe(true);

    await releaseAwaitingDecisionSlot(pg, themeId, answered, 'priority', 1, new Map(), {
      decisionPending: async () => false,
    });

    const rows = await items();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: 'queued', result: null });
  }, 30_000);
});
