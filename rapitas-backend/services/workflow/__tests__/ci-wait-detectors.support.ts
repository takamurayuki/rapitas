/**
 * ci-wait-detectors.support
 *
 * Real-SQLite fixture shared by the CI-wait detector tests (task 1571): the database, the
 * collected WARN/ERROR lines and cycle events, and the rows that make a task look CI-waiting.
 * Not responsible for importing any detector — each test does that after this module's mocks.
 */
import { afterAll, mock } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PrismaClient } from '../../../generated/prisma-sqlite';
import { SQLITE_INIT_SQL } from '../../../src/generated/sqlite-init-sql';

const dir = mkdtempSync(join(tmpdir(), 'rapitas-ci-detect-'));
const dbPath = join(dir, 'test.db');
const init = new Database(dbPath);
init.exec(SQLITE_INIT_SQL);
init.close();

export const db = new PrismaClient({ datasources: { db: { url: `file:${dbPath}` } } });

/** WARN and ERROR lines written by any module under test. */
export const warnings: string[] = [];
/** Cycle events as `[event, payload]`. */
export const cycleEvents: Array<[string, Record<string, unknown>]> = [];

const logger = {
  info() {},
  debug() {},
  warn: (...a: unknown[]) => warnings.push(`warn ${a.map((v) => JSON.stringify(v)).join(' ')}`),
  error: (...a: unknown[]) => warnings.push(`error ${a.map((v) => JSON.stringify(v)).join(' ')}`),
};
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
mock.module('../../observability', () => ({
  logCycleEvent: (event: string, payload: Record<string, unknown>) =>
    cycleEvents.push([event, payload]),
  getCycleLogFilePath: () => '',
}));
mock.module('../auto-run/auto-run-lifecycle', () => ({ broadcastAutoRunUpdateImpl: () => {} }));
mock.module('../workflow-runner', () => ({
  WorkflowRunner: {
    getInstance: () => ({
      startProcessing: () => {},
      isProcessing: () => false,
      releaseQueueItem: () => true,
    }),
  },
}));
mock.module('../../agents/stop-task-agents', () => ({
  stopTaskAgents: async () => ({ stopped: 0 }),
}));

afterAll(async () => {
  await db.$disconnect();
  rmSync(dir, { recursive: true, force: true });
});

/** The latest-transition cause that makes the shared predicate true. */
export const HOLD_CAUSE = 'verify_awaiting_required_merge';
/** A cause that leaves the task in the same shape but is not a CI wait. */
export const OTHER_CAUSE = 'file_saved:verify';

const HOUR_MS = 60 * 60 * 1000;

/**
 * Empty every table the fixtures write and forget collected output.
 *
 * @returns The id of a fresh development theme. / 新しい開発テーマのID
 */
export async function resetFixture(): Promise<number> {
  await db.notification.deleteMany();
  await db.workflowQueueItem.deleteMany();
  await db.workflowTransition.deleteMany();
  await db.themeAutoRun.deleteMany();
  // eslint-disable-next-line local/no-unguarded-task-delete -- throwaway database in a temp dir
  await db.task.deleteMany();
  await db.theme.deleteMany();
  warnings.length = 0;
  cycleEvents.length = 0;
  const theme = await db.theme.create({
    data: { name: 't', isDevelopment: true, workingDirectory: '/x' },
  });
  return theme.id;
}

/**
 * Create one task, untouched for an hour (past the 45-minute orphan threshold).
 *
 * @param themeId - Owning theme. / テーマID
 * @param status - Task status. / タスク状態
 * @param workflowStatus - Workflow status. / ワークフロー状態
 * @returns Task id. / タスクID
 */
export async function seedTask(
  themeId: number,
  status: string,
  workflowStatus: string,
): Promise<number> {
  const task = await db.task.create({
    data: {
      title: 'T',
      themeId,
      status,
      workflowStatus,
      updatedAt: new Date(Date.now() - HOUR_MS),
    },
  });
  return task.id;
}

/**
 * Record the task's latest transition, ten hours old so it is not "recent progress".
 *
 * @param taskId - Task. / タスクID
 * @param cause - Transition cause. / 遷移の cause
 */
export async function seedTransition(taskId: number, cause: string): Promise<void> {
  await db.workflowTransition.create({
    data: {
      taskId,
      fromStatus: 'verify_done',
      toStatus: 'verify_done',
      actor: 'system',
      cause,
      createdAt: new Date(Date.now() - 10 * HOUR_MS),
    },
  });
}

/**
 * Create a task parked at verify_done / in-progress with the given latest cause.
 *
 * @param themeId - Owning theme. / テーマID
 * @param cause - Latest transition cause; {@link HOLD_CAUSE} means CI-waiting. / 最新の cause
 * @returns Task id. / タスクID
 */
export async function seedHeldTask(themeId: number, cause: string = HOLD_CAUSE): Promise<number> {
  const id = await seedTask(themeId, 'in-progress', 'verify_done');
  await seedTransition(id, cause);
  return id;
}

/**
 * Create one queue item that started an hour ago (past the 40-minute sweep threshold).
 *
 * @param taskId - Task. / タスクID
 * @param themeId - Theme. / テーマID
 * @param status - Item status. / 項目の状態
 * @param currentPhase - Item phase. / 項目のフェーズ
 * @returns Item id. / 項目ID
 */
export async function seedItem(
  taskId: number,
  themeId: number,
  status: string,
  currentPhase: string,
): Promise<number> {
  const item = await db.workflowQueueItem.create({
    data: {
      taskId,
      themeId,
      status,
      currentPhase,
      startedAt: new Date(Date.now() - HOUR_MS),
    },
  });
  return item.id;
}

/** Mark the theme as running with the given current task (or none). */
export async function seedAutoRun(themeId: number, currentTaskId: number | null): Promise<void> {
  await db.themeAutoRun.create({
    data: { themeId, enabled: true, status: 'running', currentTaskId },
  });
}

/** Every row the detectors may mutate, for "nothing changed" comparisons. */
export async function snapshot(): Promise<unknown> {
  return {
    tasks: await db.task.findMany({ orderBy: { id: 'asc' } }),
    items: await db.workflowQueueItem.findMany({ orderBy: { id: 'asc' } }),
    transitions: await db.workflowTransition.findMany({ orderBy: { id: 'asc' } }),
    autoRuns: await db.themeAutoRun.findMany({ orderBy: { themeId: 'asc' } }),
  };
}
