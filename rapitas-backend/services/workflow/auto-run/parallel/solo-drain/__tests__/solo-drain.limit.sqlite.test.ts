/**
 * solo-drain.limit.sqlite.test
 *
 * Task 1901 through the production entries and a real SQLite database: the
 * companion selection takes another task once a solo wait passed its limit, the
 * postponed task is the head the scheduler picks when nothing runs, and while
 * it runs the parallel filter keeps planned tasks out.
 */
import { afterAll, beforeEach, expect, mock, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PrismaClient } from '../../../../../../generated/prisma-sqlite';
import { SQLITE_INIT_SQL } from '../../../../../../src/generated/sqlite-init-sql';
import type { PrismaClient as AppClient } from '../../../../../../generated/prisma-postgres';

const dir = mkdtempSync(join(tmpdir(), 'rapitas-solo-limit-'));
const dbPath = join(dir, 'test.db');
// NOTE: The scheduler and the reservation stop while a restart wait is saved in RAPITAS_DATA_DIR.
// A shell started by the live backend points there, so these tests read an empty directory.
const hostDataDir = process.env.RAPITAS_DATA_DIR;
process.env.RAPITAS_DATA_DIR = dir;
const init = new Database(dbPath);
init.exec(SQLITE_INIT_SQL);
init.close();
const db = new PrismaClient({ datasources: { db: { url: `file:${dbPath}` } } });
const database = await import('../../../../../../config/database');
mock.module('../../../../../../config/database', () => ({ ...database, prisma: db }));
const config = await import('../../../../../../config');
mock.module('../../../../../../config', () => ({ ...config, prisma: db }));
// Host-dependent holds of the scheduler: a busy CPU or a moved HEAD must not decide this test.
mock.module('../../../auto-run-advance-gates', () => ({
  peekCalendarHold: async () => false,
  peekMergeBarrierHold: () => false,
  checkResourceContentionGate: async () => false,
  checkCalendarSlotGate: async () => false,
  checkMergeBarrierGate: () => false,
}));
mock.module('../../../dev-restart-on-dry', () => ({ maybeRestartForUpdate: async () => false }));

const { selectCompanionTask } = await import('../../companion-selection');
const { selectAndEnqueueNextTask } = await import('../../../auto-run-advance-select');
const { selectNextTask } = await import('../../../auto-run-selection');
const { buildParallelFilter } = await import('../../parallel-filter');
const client = db as unknown as AppClient;

const MIN = 60_000;

beforeEach(async () => {
  delete process.env.AUTO_RUN_GLOBAL_MAX_CONCURRENCY;
  delete process.env.AUTO_RUN_THEME_MAX_CONCURRENCY;
  await db.workflowTransition.deleteMany();
  await db.workflowQueueItem.deleteMany();
  await db.workflowFile.deleteMany();
  await db.themeAutoRun.deleteMany();
  await db.task.deleteMany();
  await db.theme.deleteMany();
  await db.userSettings.deleteMany();
  await db.userSettings.create({
    data: { autoRunMaxConcurrency: 3, autoRunMaxConcurrencyPerTheme: 3 },
  });
});

afterAll(async () => {
  await db.$disconnect();
  rmSync(dir, { recursive: true, force: true });
  if (hostDataDir === undefined) delete process.env.RAPITAS_DATA_DIR;
  else process.env.RAPITAS_DATA_DIR = hostDataDir;
});

async function seedTheme(): Promise<number> {
  const theme = await db.theme.create({
    data: { name: 'solo-limit', workingDirectory: 'Z:/solo-limit-fake/repo' },
  });
  await db.themeAutoRun.create({
    data: { themeId: theme.id, status: 'running', enabled: true },
  });
  return theme.id;
}

async function seedTask(
  themeId: number,
  priority: string,
  file: string | null,
  over: { status?: string; workflowStatus?: string } = {},
): Promise<number> {
  const row = await db.task.create({
    data: {
      title: file ?? 'planless',
      themeId,
      priority,
      status: over.status ?? 'todo',
      workflowStatus: over.workflowStatus ?? 'plan_approved',
    },
  });
  if (file) {
    const content = `\`\`\`json:plan-declaration\n${JSON.stringify({
      version: 1,
      files: [file],
      commands: [],
      externalHosts: [],
    })}\n\`\`\`\n`;
    await db.workflowFile.create({
      data: {
        taskId: row.id,
        fileType: 'plan',
        content,
        sha256: `sha-${row.id}`,
        sizeBytes: content.length,
      },
    });
  }
  return row.id;
}

async function seedWaitRow(taskId: number, agoMs: number, reason: string, edge = 'started') {
  await db.workflowTransition.create({
    data: {
      taskId,
      fromStatus: 'plan_approved',
      toStatus: 'plan_approved',
      actor: 'system',
      cause: `solo_wait_${edge}`,
      createdAt: new Date(Date.now() - agoMs),
      metadata: JSON.stringify({ reason }),
    },
  });
}

const reasonsOf = async (taskId: number) =>
  (await db.workflowTransition.findMany({ where: { taskId }, orderBy: { id: 'asc' } }))
    .filter((r) => r.cause.startsWith('solo_wait_'))
    .map((r) => `${r.cause}:${(JSON.parse(r.metadata ?? '{}') as { reason?: string }).reason}`);

const headOf = async (themeId: number) =>
  (await db.themeAutoRun.findFirst({ where: { themeId } }))?.currentTaskId ?? null;

/** A wait that passed its limit: started 61 minutes ago, postponed one minute ago. */
async function seedPostponed(taskId: number) {
  await seedWaitRow(taskId, 61 * MIN, 'conflict_prone_file');
  await seedWaitRow(taskId, MIN, 'limit_exceeded', 'ended');
}

test('past the limit the companion selection takes another task', async () => {
  const themeId = await seedTheme();
  const runningId = await seedTask(themeId, 'medium', 'rapitas-backend/services/running/a.ts', {
    status: 'in-progress',
  });
  const anyId = await seedTask(themeId, 'low', 'rapitas-backend/tsconfig.json');
  const otherId = await seedTask(themeId, 'high', 'rapitas-backend/services/other/b.ts');
  await db.themeAutoRun.updateMany({ where: { themeId }, data: { currentTaskId: runningId } });
  await seedWaitRow(anyId, 61 * MIN, 'conflict_prone_file');

  const result = await selectCompanionTask(client, themeId, 'priority', {
    enqueue: async () => {},
  });

  expect(result).toEqual({ selected: otherId });
  expect(await reasonsOf(anyId)).toEqual([
    'solo_wait_started:conflict_prone_file',
    'solo_wait_ended:limit_exceeded',
  ]);
});

test('a closed limited wait still rests the other waits', async () => {
  const themeId = await seedTheme();
  const runningId = await seedTask(themeId, 'medium', 'rapitas-backend/services/running/a.ts', {
    status: 'in-progress',
  });
  const closedId = await seedTask(themeId, 'low', 'rapitas-backend/tsconfig.json', {
    status: 'blocked',
  });
  const waitingId = await seedTask(themeId, 'low', 'rapitas-backend/package.json');
  const otherId = await seedTask(themeId, 'high', 'rapitas-backend/services/other/b.ts');
  await db.themeAutoRun.updateMany({ where: { themeId }, data: { currentTaskId: runningId } });
  await seedWaitRow(closedId, 80 * MIN, 'conflict_prone_file');
  await seedWaitRow(closedId, 20 * MIN, 'limit_exceeded', 'ended');
  await seedWaitRow(closedId, 10 * MIN, 'unstartable', 'ended');
  // Overdue enough to hold (40 minutes) if the rest were forgotten with the closed wait.
  await seedWaitRow(waitingId, 40 * MIN, 'conflict_prone_file');

  const result = await selectCompanionTask(client, themeId, 'priority', {
    enqueue: async () => {},
  });

  expect(result).toEqual({ selected: otherId });
  expect(await reasonsOf(waitingId)).toEqual(['solo_wait_started:conflict_prone_file']);
});

test('the postponed task starts first once nothing runs', async () => {
  const themeId = await seedTheme();
  const anyId = await seedTask(themeId, 'low', 'rapitas-backend/tsconfig.json');
  await seedTask(themeId, 'high', 'rapitas-backend/services/other/b.ts');
  await seedPostponed(anyId);

  await selectAndEnqueueNextTask(client, themeId, 'priority', 0, new Map());

  expect(await headOf(themeId)).toBe(anyId);
});

test('while it runs, planned tasks are refused and a planless one enters', async () => {
  const themeId = await seedTheme();
  const anyId = await seedTask(themeId, 'low', 'rapitas-backend/tsconfig.json');
  const plannedId = await seedTask(themeId, 'high', 'rapitas-backend/services/other/b.ts');
  const planlessId = await seedTask(themeId, 'medium', null, { workflowStatus: 'draft' });
  await seedPostponed(anyId);
  await selectAndEnqueueNextTask(client, themeId, 'priority', 0, new Map());
  expect(await headOf(themeId)).toBe(anyId);
  await db.task.update({ where: { id: anyId }, data: { status: 'in-progress' } });

  const filter = buildParallelFilter(client, [{ taskId: anyId, sameTheme: true }], null);
  const result = await selectNextTask(
    client,
    themeId,
    'priority',
    [anyId],
    1,
    null,
    undefined,
    filter,
  );

  expect(result).toMatchObject({ found: true, taskId: planlessId });
  expect(result.rejected).toContainEqual(
    expect.objectContaining({ taskId: plannedId, reason: 'conflict_prone_file' }),
  );
  // The production selection beside a running head builds its own filter: it skips the
  // higher-priority planned task and takes the planless one.
  const companion = await selectCompanionTask(client, themeId, 'priority', {
    enqueue: async () => {},
  });
  expect(companion).toEqual({ selected: planlessId });
});
