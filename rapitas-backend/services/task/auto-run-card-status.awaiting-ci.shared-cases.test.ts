/** 表示・枠の割り振り・claim の 3 経路に同じケース表を当て、判定が割れないことを固定する（task 1823）。 */
import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PrismaClient as PostgresClient } from '../../generated/prisma-postgres';
import { PrismaClient } from '../../generated/prisma-sqlite';
import { SQLITE_INIT_SQL } from '../../src/generated/sqlite-init-sql';
import { AWAITING_CI_CASES, historyOf } from '../workflow/awaiting-ci-cases.fixture';
import { attachAutoRunCardStatus } from './auto-run-card-status';

const dir = mkdtempSync(join(tmpdir(), 'rapitas-t1823-shared-'));
const dbPath = join(dir, 'test.db');
const init = new Database(dbPath);
init.exec(SQLITE_INIT_SQL);
init.close();
const db = new PrismaClient({ datasources: { db: { url: `file:${dbPath}` } } });

mock.module('../../config', () => ({ prisma: db }));
const { readTaskAwaitingCi } = await import('../workflow/awaiting-ci-lookup');
const { taskParkedForCi } = await import('../workflow/workflow-runner-item-claim');

afterAll(async () => {
  await db.$disconnect();
  rmSync(dir, { recursive: true, force: true });
});

beforeEach(async () => {
  await db.workflowTransition.deleteMany();
  await db.task.deleteMany();
  await db.theme.deleteMany();
});

describe('3 経路が同じ規則で CI 待ちを判定する', () => {
  test.each(AWAITING_CI_CASES)('$name', async (c) => {
    const { expected } = c;
    const theme = await db.theme.create({
      data: { name: 'テーマ', isDevelopment: true, workingDirectory: '/repo' },
    });
    const task = await db.task.create({
      data: {
        title: 'CI 待ち',
        themeId: theme.id,
        status: 'in-progress',
        workflowStatus: 'verify_done',
      },
    });
    for (const [i, cause] of historyOf(c).entries()) {
      await db.workflowTransition.create({
        data: {
          taskId: task.id,
          actor: 'system',
          fromStatus: 'verify_done',
          toStatus: 'verify_done',
          cause,
          createdAt: new Date(Date.UTC(2026, 10, 27, 0, i)),
        },
      });
    }
    const rows = await db.task.findMany({ where: { id: task.id }, include: { theme: true } });
    const [card] = await attachAutoRunCardStatus(db as unknown as PostgresClient, rows);
    const display = card.autoRunAwaitingCi === true;
    const slot = await readTaskAwaitingCi(task.id, db);
    const claim = await db.$transaction((tx) =>
      taskParkedForCi(tx as unknown as Parameters<typeof taskParkedForCi>[0], task.id),
    );
    expect({ display, slot, claim }).toEqual({
      display: expected,
      slot: expected,
      claim: expected,
    });
  });
});
