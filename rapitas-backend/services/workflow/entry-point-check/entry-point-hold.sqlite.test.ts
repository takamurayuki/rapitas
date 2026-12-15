/**
 * entry-point-hold.sqlite.test
 *
 * The hold transaction against a real SQLite database (the desktop provider):
 * the status change and the record land together or not at all, once per row.
 *
 * Run this file on its own: bun's mock.module is process-global.
 */
import { afterAll, beforeEach, expect, mock, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PrismaClient } from '../../../generated/prisma-sqlite';
import { SQLITE_INIT_SQL } from '../../../src/generated/sqlite-init-sql';

const dir = mkdtempSync(join(tmpdir(), 'rapitas-t1902-entry-point-'));
const dbPath = join(dir, 'test.db');
const init = new Database(dbPath);
init.exec(SQLITE_INIT_SQL);
init.close();
const db = new PrismaClient({ datasources: { db: { url: `file:${dbPath}` } } });

const logger = { info() {}, debug() {}, warn() {}, error() {}, fatal() {}, trace() {} };
mock.module('../../../config/logger', () => ({ logger, createLogger: () => logger }));
mock.module('../../../config', () => ({ prisma: db }));

const { defaultEntryPointCheckDeps } = await import('./entry-point-deps');
const { holdOnce } = defaultEntryPointCheckDeps();

afterAll(async () => {
  await db.$disconnect();
  rmSync(dir, { recursive: true, force: true });
});

let taskId = 0;
beforeEach(async () => {
  await db.workflowTransition.deleteMany();
  await db.task.deleteMany();
  taskId = (await db.task.create({ data: { title: 't', workflowStatus: 'in_progress' } })).id;
});

const row = { key: 'k1', component: 'part', entry: '`entry`', test: 'name' };
const hold = () => holdOnce(taskId, [row], 'plan_approved', new Date());
const status = async () =>
  (await db.task.findUnique({ where: { id: taskId } }))?.workflowStatus ?? null;

test('状態の差し戻しと記録が1回だけ残る', async () => {
  const outcomes = await Promise.all([hold(), hold()]);

  expect(outcomes.map((o) => o.kind).sort()).toEqual(['held', 'moved']);
  expect(await status()).toBe('plan_approved');
  expect(await db.workflowTransition.count({ where: { cause: 'entry_point_hold' } })).toBe(1);

  await db.task.update({ where: { id: taskId }, data: { workflowStatus: 'in_progress' } });
  expect((await hold()).kind).toBe('already');
  expect(await status()).toBe('in_progress');
});

test('記録の書き込みが失敗したら状態も戻る', async () => {
  await db.$executeRawUnsafe(
    `CREATE TRIGGER deny_hold BEFORE INSERT ON "WorkflowTransition" BEGIN SELECT RAISE(ABORT, 'denied'); END`,
  );
  try {
    await expect(hold()).rejects.toThrow();
    expect(await status()).toBe('in_progress');
    expect(await db.workflowTransition.count()).toBe(0);
  } finally {
    await db.$executeRawUnsafe('DROP TRIGGER deny_hold');
  }
});
