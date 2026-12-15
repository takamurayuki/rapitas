/**
 * solo-drain.sqlite.test
 *
 * Task 1777 through the real selectNextTask and a real SQLite database: the
 * queries of the solo wait are valid Prisma (a rejected one would be swallowed
 * and silently disable the feature), and the whole sequence — refused, held
 * back, started alone, wait ended — works on stored rows.
 */
import { afterAll, expect, mock, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PrismaClient } from '../../../../../../generated/prisma-sqlite';
import { SQLITE_INIT_SQL } from '../../../../../../src/generated/sqlite-init-sql';
import type { PrismaClient as AppClient } from '../../../../../../generated/prisma-postgres';

const dir = mkdtempSync(join(tmpdir(), 'rapitas-solo-drain-'));
const dbPath = join(dir, 'test.db');
const init = new Database(dbPath);
init.exec(SQLITE_INIT_SQL);
init.close();
const db = new PrismaClient({ datasources: { db: { url: `file:${dbPath}` } } });
mock.module('../../../../../../config/database', () => ({ prisma: db }));

const { selectNextTask } = await import('../../../auto-run-selection');
const { buildParallelFilter } = await import('../../parallel-filter');
const client = db as unknown as AppClient;

afterAll(async () => {
  await db.$disconnect();
  rmSync(dir, { recursive: true, force: true });
});

const plan = (file: string) =>
  `\`\`\`json:plan-declaration\n${JSON.stringify({
    version: 1,
    files: [file],
    commands: [],
    externalHosts: [],
  })}\n\`\`\`\n`;

async function seedTask(themeId: number, priority: string, file: string, status = 'todo') {
  const row = await db.task.create({
    data: { title: file, themeId, priority, status, workflowStatus: 'plan_approved' },
  });
  await db.workflowFile.create({
    data: {
      taskId: row.id,
      fileType: 'plan',
      content: plan(file),
      sha256: `sha-${row.id}`,
      sizeBytes: plan(file).length,
    },
  });
  return row.id;
}

test('refused → held back → started alone → wait ended, on real rows', async () => {
  delete process.env.AUTO_RUN_GLOBAL_MAX_CONCURRENCY;
  delete process.env.AUTO_RUN_THEME_MAX_CONCURRENCY;
  await db.userSettings.create({
    data: { autoRunMaxConcurrency: 3, autoRunMaxConcurrencyPerTheme: 3 },
  });
  const theme = await db.theme.create({
    data: { name: 'solo', workingDirectory: 'Z:/solo-drain-fake/repo' },
  });
  const runningId = await seedTask(
    theme.id,
    'medium',
    'rapitas-backend/services/running/a.ts',
    'in-progress',
  );
  const anyId = await seedTask(theme.id, 'low', 'rapitas-backend/tsconfig.json');
  const otherId = await seedTask(theme.id, 'high', 'rapitas-backend/services/other/b.ts');
  await db.themeAutoRun.create({
    data: { themeId: theme.id, status: 'running', enabled: true, currentTaskId: runningId },
  });
  const rows = () =>
    db.workflowTransition.findMany({ where: { taskId: anyId }, orderBy: { id: 'asc' } });
  const pick = () => {
    const filter = buildParallelFilter(client, [{ taskId: runningId, sameTheme: true }], null);
    return selectNextTask(client, theme.id, 'priority', [runningId], 1, null, undefined, filter);
  };

  expect(await pick()).toMatchObject({ found: true, taskId: otherId });
  expect((await rows()).map((r) => r.cause)).toEqual(['solo_wait_started']);

  await db.workflowTransition.updateMany({
    where: { taskId: anyId },
    data: { createdAt: new Date(Date.now() - 31 * 60_000) },
  });
  expect(await pick()).toMatchObject({ found: false, reason: 'parallel_conflict' });

  await db.themeAutoRun.updateMany({ where: { themeId: theme.id }, data: { currentTaskId: null } });
  await db.task.update({ where: { id: runningId }, data: { status: 'done' } });
  const alone = await selectNextTask(client, theme.id, 'priority', [], 0);
  expect(alone).toMatchObject({ found: true, taskId: anyId });

  await db.themeAutoRun.updateMany({
    where: { themeId: theme.id },
    data: { currentTaskId: anyId },
  });
  await selectNextTask(client, theme.id, 'priority', [anyId], 1);
  expect((await rows()).map((r) => r.cause)).toEqual(['solo_wait_started', 'solo_wait_ended']);
});
