/**
 * task-create-workspace-inherit.test
 *
 * POST /tasks gives the new row its parent's workspace when no session is
 * present, and keeps the session's workspace when one is. Real SQLite, real
 * `config/database`, so a missing `$extends` there fails here.
 */
import { afterAll, describe, expect, it, mock } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { Database } from 'bun:sqlite';
import { Elysia } from 'elysia';
import { SQLITE_INIT_SQL } from '../../src/generated/sqlite-init-sql';

const logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
mock.module('../../config/logger', () => ({
  createLogger: () => logger,
  logger,
  getBackendLogFilePath: () => '',
}));

const workDir = mkdtempSync(join(tmpdir(), 'task-ws-inherit-'));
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
const { taskCreateRoute } = await import('./task-create-route');
const { runInWorkspace } = await import('../../services/tenancy/workspace-context');

const { createChildWorkspaceExtension } =
  await import('../../services/tenancy/child-workspace-extension');

const app = new Elysia().use(taskCreateRoute);

for (const id of [1, 2]) {
  await prisma.workspace.create({ data: { id, name: `ws${id}`, slug: `ws${id}` } });
}
const owned = await prisma.theme.create({ data: { name: 'owned', workspaceId: 1 } });
const unowned = await prisma.theme.create({ data: { name: 'unowned' } });
const otherParent = await prisma.task.create({ data: { title: 'parent', workspaceId: 2 } });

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

/** POST a task through the route and return the stored workspaceId. */
async function posted(body: Record<string, unknown>): Promise<number | null> {
  const response = await app.handle(
    new Request('http://localhost/', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
  );
  const created = (await response.json()) as { id: number };
  const row = await prisma.task.findFirstOrThrow({ where: { id: created.id } });
  return row.workspaceId;
}

describe('POST /tasks workspace inheritance', () => {
  it('sessionless create takes the theme workspace', async () => {
    expect(await posted({ title: 'a', themeId: owned.id })).toBe(1);
  });

  it('theme without workspace stays null', async () => {
    expect(await posted({ title: 'b', themeId: unowned.id })).toBeNull();
  });

  it('parent task wins over theme', async () => {
    expect(await posted({ title: 'c', themeId: owned.id, parentId: otherParent.id })).toBe(2);
  });

  it('parent without workspace falls back to the theme', async () => {
    const parent = await prisma.task.create({ data: { title: 'unowned parent' } });
    expect(await posted({ title: 'g', themeId: owned.id, parentId: parent.id })).toBe(1);
  });

  it('rootless task stays null', async () => {
    expect(await posted({ title: 'd' })).toBeNull();
  });

  it('explicit null is kept', async () => {
    const row = await prisma.task.create({
      data: { title: 'e', themeId: owned.id, workspaceId: null },
    });
    expect(row.workspaceId).toBeNull();
  });

  it('failed parent task lookup does not fall back to the theme', async () => {
    const extension = createChildWorkspaceExtension({
      task: {
        findFirst: async () => {
          throw new Error('boom');
        },
      },
      theme: { findFirst: async () => ({ workspaceId: 1 }) },
    });
    const written = await extension.query.$allModels.$allOperations({
      model: 'Task',
      operation: 'create',
      args: { data: { title: 'h', parentId: 1, themeId: 1 } },
      query: async (args) => args,
    });
    expect(written).toEqual({ data: { title: 'h', parentId: 1, themeId: 1 } });
  });

  it('a signed-in request keeps its own workspace over the theme', async () => {
    const workspaceId = await runInWorkspace(2, () => posted({ title: 'f', themeId: owned.id }));
    expect(workspaceId).toBe(2);
  });
});
