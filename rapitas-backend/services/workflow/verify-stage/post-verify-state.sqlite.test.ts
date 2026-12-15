/**
 * post-verify-sqlite.test
 *
 * The publication id and the delivery written by settlePublication survive a
 * real SQLite round trip, and the state reads them back.
 */
import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PrismaClient } from '../../../generated/prisma-sqlite';
import { SQLITE_INIT_SQL } from '../../../src/generated/sqlite-init-sql';

const dir = mkdtempSync(join(tmpdir(), 'rapitas-t1875-post-verify-'));
const dbPath = join(dir, 'test.db');
const init = new Database(dbPath);
init.exec(SQLITE_INIT_SQL);
init.close();
const db = new PrismaClient({ datasources: { db: { url: `file:${dbPath}` } } });

const noop = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
mock.module('../../../config/logger', () => ({ createLogger: () => noop, logger: noop }));
mock.module('../../../config/database', () => ({
  prisma: db,
  ensureDatabaseConnection: () => Promise.resolve(),
}));
mock.module('../../../config', () => ({ prisma: db, createLogger: () => noop }));

const { settlePublication } = await import('./publication-settle');
const { flushVerifyStageWrites, resetVerifyStageState } = await import('./stage-recorder');
const { readTaskStageRecords } = await import('./stage-query');
const { readPostVerify } = await import('../verify-review-stage');

afterAll(async () => {
  await db.$disconnect();
  rmSync(dir, { recursive: true, force: true });
});

beforeEach(async () => {
  resetVerifyStageState();
  await db.timelineEvent.deleteMany();
  await db.task.deleteMany();
});

describe('post-verify state against real SQLite', () => {
  test('delivery and publicationId survive sqlite round trip', async () => {
    const task = await db.task.create({
      data: { title: 't', status: 'in-progress', workflowStatus: 'verify_done' },
    });
    const requested = { autoCommit: true, autoCreatePR: true, autoMergePR: false };
    await settlePublication(
      task.id,
      async () => ({
        requested,
        autoCommitResult: { success: true, filesChanged: 1 },
        autoPRResult: { success: true },
      }),
      () => false,
      async () => 'pr',
    );
    await flushVerifyStageWrites();
    const { settles } = await readTaskStageRecords(db as never, task.id);
    expect(settles).toHaveLength(1);
    expect(settles[0].delivery).toBe('pr');
    expect(settles[0].publicationId).toBeString();
    expect(await readPostVerify(task.id, null)).toEqual({
      state: 'pr_created_manual_merge',
      running: false,
    });
  });
});
