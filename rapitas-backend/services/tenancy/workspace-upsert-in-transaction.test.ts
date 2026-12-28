/**
 * workspace-upsert-in-transaction.test
 *
 * A signed-in upsert of an owned model inside an interactive transaction must
 * write through that transaction. The emulated upsert wrote through the base
 * client — a second connection — which waited for the transaction's own write
 * lock until the 5 s transaction timeout expired. Every signed-in answer that
 * saved question.md (writeWorkflowFile) therefore rolled back with "Transaction
 * already closed" while the screen-mock pause written outside it stayed
 * (tasks 2320 and 2323, 2026-12-26). Real SQLite.
 */
import { afterAll, describe, expect, it, mock } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { Database } from 'bun:sqlite';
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

const workDir = mkdtempSync(join(tmpdir(), 'ws-upsert-tx-'));
const dbPath = join(workDir, 'test.db');
const schema = new Database(dbPath);
// The init SQL references tables before creating them.
schema.exec('PRAGMA foreign_keys = OFF;');
schema.exec('PRAGMA journal_mode = WAL;');
schema.exec(SQLITE_INIT_SQL);
schema.close();

const previousUrl = process.env.DATABASE_URL;
process.env.DATABASE_URL = `file:${dbPath.split(sep).join('/')}`;

const { prisma } = await import('../../config/database');
const { runInWorkspace } = await import('./workspace-context');
const { writeWorkflowFile } = await import('../workflow/workflow-file-utils');

for (const id of [1, 2]) {
  await prisma.workspace.create({ data: { id, name: `ws${id}`, slug: `ws${id}` } });
}

afterAll(async () => {
  await prisma.$disconnect();
  if (previousUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = previousUrl;
  try {
    rmSync(workDir, { recursive: true, force: true });
  } catch {
    // Windows can keep the engine's file handle a moment longer; the OS temp dir is disposable.
  }
});

async function seedTask(workspaceId: number): Promise<number> {
  const task = await prisma.task.create({ data: { title: 't', workspaceId } });
  return task.id;
}

/** Elapsed ms of `run`; a lock wait shows up as the 5 s transaction timeout. */
async function timed(run: () => Promise<unknown>): Promise<number> {
  const started = performance.now();
  await run();
  return performance.now() - started;
}

describe('signed-in upsert inside a transaction', () => {
  it('writeWorkflowFile saves question.md for a signed-in request', async () => {
    const taskId = await seedTask(1);
    const ms = await timed(() =>
      runInWorkspace(1, () => writeWorkflowFile(taskId, 'question', '# 質問')),
    );
    expect(ms).toBeLessThan(3000);
    const row = await prisma.workflowFile.findFirst({ where: { taskId, fileType: 'question' } });
    expect(row?.content).toBe('# 質問');
  });

  it('creates through the transaction and stamps the workspace', async () => {
    const taskId = await seedTask(1);
    await runInWorkspace(1, () =>
      prisma.$transaction(async (tx) => {
        await tx.task.update({ where: { id: taskId }, data: { updatedAt: new Date() } });
        await tx.workflowFile.upsert({
          where: { taskId_fileType: { taskId, fileType: 'plan' } },
          create: { taskId, fileType: 'plan', content: 'a', sha256: 'x', sizeBytes: 1 },
          update: { content: 'b' },
        });
      }),
    );
    const row = await prisma.workflowFile.findFirst({ where: { taskId, fileType: 'plan' } });
    expect({ content: row?.content, workspaceId: row?.workspaceId }).toEqual({
      content: 'a',
      workspaceId: 1,
    });
  });

  it('updates the existing row through the transaction', async () => {
    const taskId = await seedTask(1);
    await prisma.workflowFile.create({
      data: {
        taskId,
        fileType: 'verify',
        content: 'old',
        sha256: 'x',
        sizeBytes: 1,
        workspaceId: 1,
      },
    });
    await runInWorkspace(1, () =>
      prisma.$transaction(async (tx) => {
        await tx.task.update({ where: { id: taskId }, data: { updatedAt: new Date() } });
        await tx.workflowFile.upsert({
          where: { taskId_fileType: { taskId, fileType: 'verify' } },
          create: { taskId, fileType: 'verify', content: 'created', sha256: 'x', sizeBytes: 1 },
          update: { content: 'new' },
        });
      }),
    );
    const rows = await prisma.workflowFile.findMany({ where: { taskId, fileType: 'verify' } });
    expect(rows.map((r) => r.content)).toEqual(['new']);
  });

  it('never updates a row of another workspace', async () => {
    const taskId = await seedTask(2);
    await prisma.workflowFile.create({
      data: {
        taskId,
        fileType: 'research',
        content: 'theirs',
        sha256: 'x',
        sizeBytes: 1,
        workspaceId: 2,
      },
    });
    await expect(
      runInWorkspace(1, () =>
        prisma.workflowFile.upsert({
          where: { taskId_fileType: { taskId, fileType: 'research' } },
          create: { taskId, fileType: 'research', content: 'mine', sha256: 'x', sizeBytes: 1 },
          update: { content: 'mine' },
        }),
      ),
    ).rejects.toMatchObject({ code: 'P2002' });
    const row = await prisma.workflowFile.findFirst({ where: { taskId, fileType: 'research' } });
    expect(row?.content).toBe('theirs');
  });
});
