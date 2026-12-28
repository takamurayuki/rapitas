/**
 * auto-run-idle-ci-red.test
 *
 * Idle themes and CI repair tasks, from processIdleThemesImpl on real SQLite
 * (task 2345): the task is auto-filed, so it has to wake the theme by itself.
 */
import { afterAll, beforeEach, describe, expect, it, mock } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PrismaClient } from '../../../generated/prisma-sqlite';
import { SQLITE_INIT_SQL } from '../../../src/generated/sqlite-init-sql';

const dir = mkdtempSync(join(tmpdir(), 'rapitas-idle-ci-red-'));
const dbPath = join(dir, 'test.db');
const initializer = new Database(dbPath);
initializer.exec(SQLITE_INIT_SQL);
initializer.close();
const db = new PrismaClient({
  datasources: { db: { url: `file:${dbPath.replaceAll('\\', '/')}` } },
});
process.env.RAPITAS_DATA_DIR = join(dir, 'data');
const noop = () => {};
const createLogger = () => ({ info: noop, warn: noop, error: noop, debug: noop });
mock.module('../../../config', () => ({ prisma: db, createLogger }));
mock.module('../../../config/database', () => ({
  prisma: db,
  ensureDatabaseConnection: () => Promise.resolve(),
}));
mock.module('../../../config/logger', () => ({
  createLogger,
  logger: createLogger(),
  getBackendLogFilePath: () => join(dir, 'backend.log'),
}));
mock.module('./auto-run-lifecycle', () => ({ broadcastAutoRunUpdateImpl: noop }));
mock.module('../../observability', () => ({ logCycleEvent: noop }));

const { processIdleThemesImpl } = await import('./auto-run-idle-themes');
const { submitConcern } = await import('../../memory/concern-backlog-service');

const NOW = new Date('2026-12-27T12:00:00Z');
const minutesAgo = (m: number) => new Date(NOW.getTime() - m * 60_000);
let themeId = 0;

beforeEach(async () => {
  await db.knowledgeEntry.deleteMany({});
  await db.task.deleteMany({});
  await db.themeAutoRun.deleteMany({});
  await db.userSettings.deleteMany({});
  await db.theme.deleteMany({});
  themeId = (await db.theme.create({ data: { name: 'T' } })).id;
});
afterAll(async () => {
  await db.$disconnect(); // Windows keeps the SQLite file locked until disconnect
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // temp dir cleanup is best-effort
  }
});

/** A CI repair task as the watch leaves it: auto-filed, its concern linked. */
async function ciRedTask() {
  const task = await db.task.create({
    data: { title: 'CI修復', status: 'todo', themeId, autoCreatedFromBacklog: true },
  });
  const { id } = await submitConcern({
    title: '[CI赤] T/develop: Build が失敗しています',
    detail: '失敗',
    type: 'bug',
    severity: 'high',
    themeId,
    source: 'ci_watch',
    dedupKey: `ci-red:${themeId}:Build`,
  });
  await db.knowledgeEntry.update({ where: { id: id! }, data: { sourceId: `task_${task.id}` } });
}

/** One idle pass over a freshly written row; returns the row's status afterwards. */
async function pass(row: { enabled: boolean; idleSince: Date; idleStoppedAt: Date | null }) {
  const state = await db.themeAutoRun.create({ data: { themeId, status: 'idle', ...row } });
  await processIdleThemesImpl(db as never, [state as never], NOW);
  return (await db.themeAutoRun.findUniqueOrThrow({ where: { id: state.id } })).status;
}

const timerStopped = { enabled: false, idleSince: minutesAgo(120), idleStoppedAt: minutesAgo(60) };

describe('idle themes with a CI repair task', () => {
  it('タイマー停止はCI赤タスクで再開する', async () => {
    await ciRedTask();
    expect(await pass(timerStopped)).toBe('running');
  });

  it('利用者停止は再開しない', async () => {
    await ciRedTask();
    expect(await pass({ ...timerStopped, idleStoppedAt: null })).toBe('idle');
    // Same theme and task, stopped by the timer instead: that one does resume.
    await db.themeAutoRun.deleteMany({});
    expect(await pass(timerStopped)).toBe('running');
  });

  it('カウント中はCI赤タスクで再開する', async () => {
    await ciRedTask();
    const counting = { enabled: true, idleSince: minutesAgo(1), idleStoppedAt: null };
    expect(await pass(counting)).toBe('running');
  });

  it('先頭の懸念が起票できなくても次の懸念で起票する', async () => {
    await db.userSettings.create({ data: { autoCreateFromBacklogLimit: 3 } });
    // An unfinished (blocked, so not runnable) repair refuses the newer concern.
    await db.task.create({
      data: {
        title: '[Bug] [CI赤] T/develop: Build が失敗しています',
        status: 'blocked',
        themeId,
      },
    });
    const next = await submitConcern({
      title: '別の不具合',
      detail: '詳細',
      type: 'bug',
      severity: 'high',
      themeId,
      source: 'agent',
      dedupKey: 'other',
    });
    await db.knowledgeEntry.update({
      where: { id: next.id! },
      data: { createdAt: minutesAgo(10) },
    });
    await submitConcern({
      title: '[CI赤] T/develop: Build が失敗しています',
      detail: '失敗',
      type: 'bug',
      severity: 'high',
      themeId,
      source: 'ci_watch',
      dedupKey: `ci-red:${themeId}:Build`,
    });

    expect(await pass(timerStopped)).toBe('running');
    const row = await db.knowledgeEntry.findUniqueOrThrow({ where: { id: next.id! } });
    expect(row.sourceId).toMatch(/^task_\d+$/);
    expect(await db.task.count()).toBe(2);
  });
});
