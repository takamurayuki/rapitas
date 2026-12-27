/**
 * developer-mode-config-workspace.test
 *
 * A developer-mode config made with no workspace in context takes its task's
 * workspace, so a signed-in request can read it back. Before this, the row
 * stayed NULL, workspace scoping hid it, and /tasks/:id/execution-status
 * answered "No execution history" to every signed-in page — the execution
 * panel showed the run settings instead of the live log. Real SQLite.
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

const workDir = mkdtempSync(join(tmpdir(), 'devmode-config-ws-'));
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
const { resolvePrismaClientCtor } = await import('../../config/prisma-client-resolver');

// No extensions: seeds rows exactly as written.
const PrismaClient = resolvePrismaClientCtor();
const plain = new PrismaClient();

for (const id of [1, 2]) {
  await prisma.workspace.create({ data: { id, name: `ws${id}`, slug: `ws${id}` } });
}

afterAll(async () => {
  await plain.$disconnect();
  await prisma.$disconnect();
  if (previousUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = previousUrl;
  try {
    rmSync(workDir, { recursive: true, force: true });
  } catch {
    // Windows can keep the engine's file handle a moment longer; the OS temp dir is disposable.
  }
});

describe('developer-mode config takes its task workspace', () => {
  it('a sessionless create stamps the task workspace', async () => {
    const task = await plain.task.create({ data: { title: 't', workspaceId: 1 } });
    const config = await prisma.developerModeConfig.create({ data: { taskId: task.id } });
    expect(config.workspaceId).toBe(1);
  });

  it('a signed-in read of that task finds the config', async () => {
    const task = await plain.task.create({ data: { title: 't', workspaceId: 1 } });
    await prisma.developerModeConfig.create({ data: { taskId: task.id } });
    const seen = await runInWorkspace(1, () =>
      prisma.developerModeConfig.findUnique({ where: { taskId: task.id } }),
    );
    expect(seen?.taskId).toBe(task.id);
  });

  it('another workspace still cannot read it', async () => {
    const task = await plain.task.create({ data: { title: 't', workspaceId: 1 } });
    await prisma.developerModeConfig.create({ data: { taskId: task.id } });
    const seen = await runInWorkspace(2, () =>
      prisma.developerModeConfig.findUnique({ where: { taskId: task.id } }),
    );
    expect(seen).toBeNull();
  });

  it('a workspace-less task leaves the config unowned', async () => {
    const task = await plain.task.create({ data: { title: 't', workspaceId: null } });
    const config = await prisma.developerModeConfig.create({ data: { taskId: task.id } });
    expect(config.workspaceId).toBeNull();
  });
});
