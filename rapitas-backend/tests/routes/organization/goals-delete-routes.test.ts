/**
 * goals-delete-routes.test
 *
 * DELETE /goals/:id and GET /goals/:id/deletion-preview through the real route
 * against real SQLite: what the screen is told it will remove is what goes,
 * a protected task blocks everything with 409, and an unknown goal is 404.
 */
import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { Elysia } from 'elysia';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PrismaClient } from '../../../generated/prisma-sqlite';
import { SQLITE_INIT_SQL } from '../../../src/generated/sqlite-init-sql';

const dir = mkdtempSync(join(tmpdir(), 'rapitas-t2178-goal-routes-'));
const dbPath = join(dir, 'test.db');
const raw = new Database(dbPath);
raw.exec(SQLITE_INIT_SQL);
const db = new PrismaClient({ datasources: { db: { url: `file:${dbPath}` } } });

const noop = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
mock.module('../../../config/logger', () => ({ createLogger: () => noop, logger: noop }));
mock.module('../../../config/database', () => ({
  prisma: db,
  ensureDatabaseConnection: () => Promise.resolve(),
}));
mock.module('../../../config', () => ({
  prisma: db,
  createLogger: () => noop,
  getProjectRoot: () => dir,
}));

const { default: goalsRoutes } = await import('../../../routes/organization/goals.routes');
const { AppError } = await import('../../../middleware/error-handler');

const app = new Elysia()
  .onError(({ error, set }) => {
    if (error instanceof AppError) {
      set.status = error.statusCode;
      return { error: error.message };
    }
    set.status = 500;
    return { error: String(error) };
  })
  .use(goalsRoutes);

const call = (method: string, path: string) =>
  app.handle(new Request(`http://localhost${path}`, { method }));

afterAll(async () => {
  await db.$disconnect();
  raw.close();
  rmSync(dir, { recursive: true, force: true });
});

beforeEach(async () => {
  await db.timelineEvent.deleteMany();
  await db.deletedTask.deleteMany();
  await db.task.deleteMany();
  await db.milestone.deleteMany();
  await db.project.deleteMany();
});

async function seed() {
  const goal = await db.project.create({ data: { name: 'G' } });
  const m = await db.milestone.create({ data: { name: 'M', projectId: goal.id } });
  await db.task.create({ data: { title: 'a', projectId: goal.id, milestoneId: m.id } });
  const b = await db.task.create({ data: { title: 'b', projectId: goal.id } });
  await db.task.create({ data: { title: 'b-sub', projectId: goal.id, parentId: b.id } });
  return goal;
}

describe('goals delete routes', () => {
  test('returns counts matching what is deleted', async () => {
    const goal = await seed();
    const preview = await (await call('GET', `/goals/${goal.id}/deletion-preview`)).json();
    expect(preview).toMatchObject({ milestones: 1, tasks: 3, protectedCount: 0 });

    const res = await call('DELETE', `/goals/${goal.id}`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect({ milestones: body.milestones, tasks: body.tasks }).toEqual({
      milestones: preview.milestones,
      tasks: preview.tasks,
    });
  });

  test('deletes goal with milestones and tasks', async () => {
    const goal = await seed();
    const res = await call('DELETE', `/goals/${goal.id}`);
    expect(res.status).toBe(200);
    expect(await db.project.count()).toBe(0);
    expect(await db.milestone.count()).toBe(0);
    expect(await db.task.count()).toBe(0);
    expect(await db.deletedTask.count()).toBe(2);
  });

  test('returns 409 with the task wording and deletes nothing when a task is protected', async () => {
    const goal = await seed();
    await db.task.updateMany({ where: { title: 'b-sub' }, data: { isProtected: true } });
    const res = await call('DELETE', `/goals/${goal.id}`);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: '保護されたタスクは削除できません',
      protectedCount: 1,
    });
    expect(await db.project.count()).toBe(1);
    expect(await db.task.count()).toBe(3);
  });

  test('returns 404 for unknown goal, and for a second delete', async () => {
    expect((await call('DELETE', '/goals/999999')).status).toBe(404);
    expect((await call('GET', '/goals/999999/deletion-preview')).status).toBe(404);
    const goal = await seed();
    expect((await call('DELETE', `/goals/${goal.id}`)).status).toBe(200);
    expect((await call('DELETE', `/goals/${goal.id}`)).status).toBe(404);
  });

  /** A goal whose only link is the parent; the subtask names no goal. */
  async function seedUnlinkedChild() {
    const goal = await db.project.create({ data: { name: 'U' } });
    const parent = await db.task.create({ data: { title: 'p', projectId: goal.id } });
    const child = await db.task.create({ data: { title: 'c', parentId: parent.id } });
    return { goal, child };
  }

  test('returns 409 when an unlinked subtask is protected', async () => {
    const { goal, child } = await seedUnlinkedChild();
    await db.task.update({ where: { id: child.id }, data: { isProtected: true } });
    const res = await call('DELETE', `/goals/${goal.id}`);
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ protectedCount: 1 });
    expect(await db.task.count()).toBe(2);
    expect(await db.project.count()).toBe(1);
  });

  test('preview counts include descendants', async () => {
    const { goal } = await seedUnlinkedChild();
    const preview = await (await call('GET', `/goals/${goal.id}/deletion-preview`)).json();
    expect(preview).toMatchObject({ tasks: 2 });
  });

  test('rolls back when measurement snapshot fails', async () => {
    const { goal } = await seedUnlinkedChild();
    raw.exec(
      "CREATE TRIGGER fail_event_insert BEFORE INSERT ON TimelineEvent BEGIN SELECT RAISE(ABORT, 'boom'); END",
    );
    try {
      const res = await call('DELETE', `/goals/${goal.id}`);
      expect(res.status).toBe(500);
    } finally {
      raw.exec('DROP TRIGGER IF EXISTS fail_event_insert');
    }
    expect(await db.project.count()).toBe(1);
    expect(await db.task.count()).toBe(2);
    expect(await db.deletedTask.count()).toBe(0);
  });
});
