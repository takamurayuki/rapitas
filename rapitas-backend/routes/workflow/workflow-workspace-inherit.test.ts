/**
 * workflow-workspace-inherit.test
 *
 * Transitions and workflow files written without a session take their task's
 * workspace — through recordTransition, a direct create inside a transaction,
 * and the file save route. Real SQLite and the real shared client.
 */
import { afterAll, describe, expect, it, mock } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { Database } from 'bun:sqlite';
import { Elysia } from 'elysia';
import { SQLITE_INIT_SQL } from '../../src/generated/sqlite-init-sql';

const logger = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
  trace: () => {},
  child: () => logger,
};
mock.module('../../config/logger', () => ({
  createLogger: () => logger,
  logger,
  getBackendLogFilePath: () => '',
}));

const workDir = mkdtempSync(join(tmpdir(), 'workflow-ws-inherit-'));
const dbPath = join(workDir, 'test.db');
const schema = new Database(dbPath);
// The init SQL references tables before creating them.
schema.exec('PRAGMA foreign_keys = OFF;');
schema.exec('PRAGMA journal_mode = WAL;');
schema.exec(SQLITE_INIT_SQL);
schema.close();

const previousUrl = process.env.DATABASE_URL;
// NOTE: One connection. With a pool, overlapping SQLite write transactions can block the engine's
// threads in the busy wait until P1008 on small runners, with or without the extension under test.
// It also makes a parent read that leaves the caller's transaction fail here.
process.env.DATABASE_URL = `file:${dbPath.split(sep).join('/')}?connection_limit=1`;

// The critic calls LLM judges and would archive the file under test.
const previousCritic = process.env.RAPITAS_PHASE_CRITIC;
process.env.RAPITAS_PHASE_CRITIC = '0';

const { prisma } = await import('../../config/database');
const { recordTransition } = await import('../../services/workflow/transition-recorder');
const { workflowRoutes } = await import('./core/workflow');

const app = new Elysia().use(workflowRoutes);

for (const id of [1, 2]) {
  await prisma.workspace.create({ data: { id, name: `ws${id}`, slug: `ws${id}` } });
}

afterAll(async () => {
  await prisma.$disconnect();
  if (previousUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = previousUrl;
  if (previousCritic === undefined) delete process.env.RAPITAS_PHASE_CRITIC;
  else process.env.RAPITAS_PHASE_CRITIC = previousCritic;
  try {
    rmSync(workDir, { recursive: true, force: true });
  } catch {
    // Windows can keep the engine's file handle a moment longer; the OS temp dir is disposable.
  }
});

const seedTask = async (workspaceId: number | null) =>
  (await prisma.task.create({ data: { title: 't', workspaceId } })).id;

const transition = (taskId: number) => ({
  taskId,
  fromStatus: 'draft',
  toStatus: 'draft',
  actor: 'system' as const,
  cause: 'test',
});

const transitionWorkspaces = async (taskId: number) =>
  (await prisma.workflowTransition.findMany({ where: { taskId } })).map((r) => r.workspaceId);

/** Write something first, so the parent is read while this transaction holds the lock. */
const createInWritingTransaction = (taskId: number) =>
  prisma.$transaction(async (tx) => {
    await tx.task.update({ where: { id: taskId }, data: { title: 'touched' } });
    return tx.workflowTransition.create({ data: transition(taskId) });
  });

async function saveResearch(taskId: number, content: string): Promise<number> {
  const response = await app.handle(
    new Request(`http://localhost/workflow/tasks/${taskId}/files/research`, {
      method: 'PUT',
      headers: { 'content-type': 'text/markdown; charset=utf-8' },
      body: content,
    }),
  );
  return response.status;
}

describe('workflow rows inherit the task workspace', () => {
  it('recordTransition stamps the task workspace', async () => {
    const taskId = await seedTask(1);
    await recordTransition(transition(taskId));
    expect(await transitionWorkspaces(taskId)).toEqual([1]);
  });

  it('create inside a writing transaction completes', async () => {
    const taskId = await seedTask(1);
    const row = await createInWritingTransaction(taskId);
    expect(row.workspaceId).toBe(1);
  }, 60_000);

  it('reads a workspace changed earlier in the same transaction', async () => {
    const taskId = await seedTask(1);
    const row = await prisma.$transaction(async (tx) => {
      await tx.task.update({ where: { id: taskId }, data: { workspaceId: 2 } });
      return tx.workflowTransition.create({ data: transition(taskId) });
    });
    expect(row.workspaceId).toBe(2);
  }, 60_000);

  it('reads a parent created earlier in the same transaction', async () => {
    const row = await prisma.$transaction(async (tx) => {
      const task = await tx.task.create({ data: { title: 'new', workspaceId: 2 } });
      return tx.workflowTransition.create({ data: transition(task.id) });
    });
    expect(row.workspaceId).toBe(2);
  }, 60_000);

  it('five concurrent transactions complete', async () => {
    const owners = [1, 2, 1, 2, 1];
    const ids: number[] = [];
    for (const owner of owners) ids.push(await seedTask(owner));
    const rows = await Promise.all(ids.map(createInWritingTransaction));
    expect(rows.map((r) => r.workspaceId)).toEqual(owners);
  }, 60_000);

  it('createMany stamps each row from its own task', async () => {
    const ids = [await seedTask(1), await seedTask(2), await seedTask(null)];
    expect(await prisma.workflowTransition.createMany({ data: [] })).toEqual({ count: 0 });
    await prisma.workflowTransition.createMany({ data: ids.map(transition) });
    const stored = await Promise.all(ids.map(transitionWorkspaces));
    expect(stored).toEqual([[1], [2], [null]]);
  });

  it('PUT research stamps the workflow file', async () => {
    const taskId = await seedTask(1);
    expect(await saveResearch(taskId, '# first\n\nbody of the first report')).toBe(200);
    const file = await prisma.workflowFile.findFirstOrThrow({ where: { taskId } });
    expect(file.workspaceId).toBe(1);
  }, 60_000);

  it('second save stamps the archived version', async () => {
    const taskId = await seedTask(1);
    await saveResearch(taskId, '# first\n\nbody of the first report');
    await prisma.task.update({ where: { id: taskId }, data: { workflowStatus: 'draft' } });
    expect(await saveResearch(taskId, '# second\n\nbody of the second report')).toBe(200);
    const version = await prisma.workflowFileVersion.findFirstOrThrow({ where: { taskId } });
    expect(version.workspaceId).toBe(1);
  }, 60_000);

  it('workspace-less task stays null', async () => {
    const taskId = await seedTask(null);
    await recordTransition(transition(taskId));
    await createInWritingTransaction(taskId);
    await saveResearch(taskId, '# first\n\nbody of the first report');
    await prisma.task.update({ where: { id: taskId }, data: { workflowStatus: 'draft' } });
    await saveResearch(taskId, '# second\n\nbody of the second report');
    const stored = await transitionWorkspaces(taskId);
    expect(stored.length).toBeGreaterThanOrEqual(2);
    expect(stored.every((w) => w === null)).toBe(true);
    const file = await prisma.workflowFile.findFirstOrThrow({ where: { taskId } });
    const version = await prisma.workflowFileVersion.findFirstOrThrow({ where: { taskId } });
    expect([file.workspaceId, version.workspaceId]).toEqual([null, null]);
  }, 60_000);
});
