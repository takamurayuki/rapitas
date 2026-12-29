/**
 * task-query-routes.merge-wait.test
 *
 * GET /tasks, in all three response forms, serves `autoRunMergeHeld` for a merge held because
 * auto-run is off (task 2074). Real SQLite and the real route, so dropping the attach call or the
 * field on the way out fails here.
 */
import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PrismaClient } from '../../../generated/prisma-sqlite';
import { SQLITE_INIT_SQL } from '../../../src/generated/sqlite-init-sql';

const dir = mkdtempSync(join(tmpdir(), 'rapitas-t2074-merge-wait-'));
const dbPath = join(dir, 'test.db');
const init = new Database(dbPath);
init.exec(SQLITE_INIT_SQL);
init.close();
const db = new PrismaClient({ datasources: { db: { url: `file:${dbPath}` } } });

const noop = () => {};
const logger = { info: noop, warn: noop, error: noop, debug: noop };
mock.module('../../../config/database', () => ({
  prisma: db,
  ensureDatabaseConnection: async () => {},
}));
mock.module('../../../config/logger', () => ({
  getBackendLogFilePath: () => '/tmp/backend.log',
  logger,
  createLogger: () => logger,
}));
mock.module('../../../config', () => ({
  prisma: db,
  createLogger: () => logger,
  logger,
  getProjectRoot: () => dir,
}));

const { taskQueryRoutes } = await import('./task-query-routes');

const OLD = new Date('2026-01-01T00:00:00Z');
const SINCE = '2026-06-01T00:00:00.000Z';

interface Row {
  id: number;
  autoRunMergeHeld?: boolean;
  postVerify?: { state: string } | null;
  subtasks?: Row[];
}

afterAll(async () => {
  await db.$disconnect();
  rmSync(dir, { recursive: true, force: true });
});

beforeEach(async () => {
  await db.workflowTransition.deleteMany();
  await db.themeAutoRun.deleteMany();
  await db.task.deleteMany();
  await db.theme.deleteMany();
});

async function makeTheme(run: { enabled: boolean; status: string }) {
  const theme = await db.theme.create({
    data: { name: 'dev', isDevelopment: true, workingDirectory: 'C:/Projects/x' },
  });
  await db.themeAutoRun.create({ data: { themeId: theme.id, ...run } });
  return theme.id;
}

async function makeTask(themeId: number, parentId?: number) {
  const task = await db.task.create({
    data: {
      title: 't',
      themeId,
      parentId,
      status: 'in-progress',
      workflowStatus: 'verify_done',
      createdAt: OLD,
      updatedAt: OLD,
    },
  });
  return task.id;
}

async function record(taskId: number, cause: string, reason?: string, createdAt?: Date) {
  await db.workflowTransition.create({
    data: {
      taskId,
      fromStatus: 'verify_done',
      toStatus: 'verify_done',
      actor: 'system',
      cause,
      metadata: reason === undefined ? undefined : JSON.stringify({ reason }),
      createdAt,
    },
  });
}

/** A task that passed verification over HTTP, then was held (or not) by the watcher. */
async function parkedTask(themeId: number, reason: string | null, parentId?: number) {
  const id = await makeTask(themeId, parentId);
  await record(id, 'verify_passed_awaiting_ci', undefined, OLD);
  if (reason !== null) await record(id, 'auto_merge_held', reason);
  return id;
}

async function get(query: string): Promise<Row[]> {
  const res = await taskQueryRoutes.handle(new Request(`http://localhost/${query}`));
  expect(res.status).toBe(200);
  const body = (await res.json()) as Row[] | { tasks: Row[] };
  return Array.isArray(body) ? body : body.tasks;
}

const FORMS = [
  ['the plain list', ''],
  ['the paginated list', '?page=1&limit=50'],
  ['the incremental list', `?since=${SINCE}`],
] as const;

describe.each(FORMS)('GET /tasks — %s', (_name, query) => {
  test('serves autoRunMergeHeld for a merge held by auto-run off', async () => {
    const themeId = await makeTheme({ enabled: false, status: 'idle' });
    const id = await parkedTask(themeId, 'auto_run_off:disabled');

    expect((await get(query)).map((t) => [t.id, t.autoRunMergeHeld])).toEqual([[id, true]]);
  });

  test('serves it on a nested subtask', async () => {
    const themeId = await makeTheme({ enabled: false, status: 'idle' });
    const parent = await makeTask(themeId);
    const child = await parkedTask(themeId, 'auto_run_off:disabled', parent);
    // The parent is what the list returns; its own row is old, the child's hold is new.
    const rows = await get(query);

    expect(rows.map((t) => t.id)).toEqual([parent]);
    expect(rows[0].subtasks?.map((t) => [t.id, t.autoRunMergeHeld])).toEqual([[child, true]]);
  });
});

describe.each(FORMS.slice(0, 2))('GET /tasks — %s, not held by auto-run off', (_name, query) => {
  test.each([
    ['another hold reason', { enabled: false, status: 'idle' }, 'review_hold'],
    ['no hold record', { enabled: false, status: 'idle' }, null],
    ['the theme resumed', { enabled: true, status: 'running' }, 'auto_run_off:disabled'],
  ])('leaves the field out when %s', async (_case, run, reason) => {
    const id = await parkedTask(await makeTheme(run), reason);
    const rows = await get(query);

    expect(rows.map((t) => t.id)).toEqual([id]);
    expect(rows[0].autoRunMergeHeld).toBeUndefined();
  });
});

describe.each(FORMS.slice(0, 2))('GET /tasks — %s, merge stopped', (_name, query) => {
  test('serves auto_merge_stopped for a stopped merge', async () => {
    const id = await makeTask(await makeTheme({ enabled: true, status: 'running' }));
    await record(id, 'auto_merge_exhausted');

    expect((await get(query)).map((t) => [t.id, t.postVerify?.state])).toEqual([
      [id, 'auto_merge_stopped'],
    ]);
  });
});

test.each([
  'auto_merge_exhausted',
  'auto_merge_blocked',
  'auto_merge_conflict_filed',
  'ci_repair',
  'verify_awaiting_required_merge',
])('GET /tasks?since= returns a task whose merge stopped or resumed (%s)', async (cause) => {
  const id = await makeTask(await makeTheme({ enabled: true, status: 'running' }));
  await record(id, cause);

  expect((await get(`?since=${SINCE}`)).map((t) => t.id)).toEqual([id]);
});

test('GET /tasks?since= returns nothing for a hold recorded before the boundary', async () => {
  const id = await makeTask(await makeTheme({ enabled: false, status: 'idle' }));
  await record(id, 'auto_merge_held', 'auto_run_off:disabled', OLD);

  expect(await get(`?since=${SINCE}`)).toEqual([]);
});
