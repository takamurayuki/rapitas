/**
 * screen-design-rule-review.sqlite.test
 *
 * Against real SQLite: the task an approval files carries its origin record from
 * the same insert, so a retry after a failed save reuses it, and a task that
 * only quotes the proposal is not taken for it (task 2283).
 */
import { afterAll, describe, expect, it, mock } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PrismaClient as PostgresClient } from '../../../generated/prisma-postgres';
import { PrismaClient } from '../../../generated/prisma-sqlite';
import { SQLITE_INIT_SQL } from '../../../src/generated/sqlite-init-sql';

const dir = mkdtempSync(join(tmpdir(), 'rapitas-t2283-rule-'));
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

const { insertParentTask } = await import('../../task/task-create-helpers');
const { approveDesignRule } = await import('./screen-design-rule-review');
const { createProposal, FILED_TASK_ACTION } = await import('./screen-design-rule-store');
type ReviewDeps = import('./screen-design-rule-review').ReviewDeps;

afterAll(async () => {
  await db.$disconnect();
  rmSync(dir, { recursive: true, force: true });
});

describe('design rule approval against SQLite', () => {
  it('起票記録はタスクと同じ insert で書かれ、再承認はそのタスクを使う', async () => {
    const proposalId = await createProposal(
      db as never,
      {
        repoKey: 'rapitas',
        rule: 'ボタンは右寄せにする',
        docPath: 'docs/design/ui-design-language.md',
        evidence: [],
        themeId: null,
        workingDirectory: null,
        status: 'pending',
        filedTaskId: null,
      },
      null,
    );
    const quoting = await db.task.create({
      data: { title: '不具合報告', description: `[screen-design-rule-proposal:${proposalId}]` },
    });
    let failSave = true;
    const deps: ReviewDeps = {
      db: {
        activityLog: {
          findMany: (a) => db.activityLog.findMany(a as never),
          findFirst: (a) => db.activityLog.findFirst(a as never),
          create: (a) => db.activityLog.create(a as never),
          update: async (a) => {
            if (failSave) throw new Error('save failed');
            return db.activityLog.update(a as never);
          },
        },
        task: { update: (a) => db.task.update(a as never) },
      },
      // The real insert of a top-level task, without the follow-ups after it.
      createTask: (input) => insertParentTask(db as unknown as PostgresClient, input),
    };

    await expect(approveDesignRule(deps, proposalId)).rejects.toThrow('save failed');
    failSave = false;
    const { taskId } = await approveDesignRule(deps, proposalId);

    expect(taskId).not.toBe(quoting.id);
    expect(await db.task.count()).toBe(2);
    const links = await db.activityLog.findMany({ where: { action: FILED_TASK_ACTION } });
    expect(links.map((l) => [l.taskId, l.metadata])).toEqual([
      [taskId, JSON.stringify({ proposalId })],
    ]);
  });
});
