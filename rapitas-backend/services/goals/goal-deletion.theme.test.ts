/**
 * goal-deletion.theme.test
 *
 * An existing SQLite database gets Theme.projectId from the startup self-heal,
 * which adds no foreign key, so both goal delete paths must empty it themselves.
 * Theme.projectId is read and written with raw SQL because a worktree's shared
 * client predates the column.
 */
import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Elysia } from 'elysia';
import { PrismaClient } from '../../generated/prisma-sqlite';
import { SQLITE_INIT_SQL } from '../../src/generated/sqlite-init-sql';

const themeCreate = SQLITE_INIT_SQL.match(/CREATE TABLE "Theme" \([^]*?\n\);/)![0];
/** The Theme table as it was before the column existed. */
const oldThemeCreate = themeCreate
  .replace(/\n\s*"projectId" INTEGER,/, '')
  .replace(/,\s*CONSTRAINT "Theme_projectId_fkey"[^\n]*?(?=,\n|\n\))/, '');

const dir = mkdtempSync(join(tmpdir(), 'rapitas-t2225-theme-goal-'));
const dbPath = join(dir, 'test.db');
const raw = new Database(dbPath);
raw.exec(SQLITE_INIT_SQL.replace(themeCreate, () => oldThemeCreate));
const db = new PrismaClient({ datasources: { db: { url: `file:${dbPath}` } } });

const noop = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
mock.module('../../config/logger', () => ({ createLogger: () => noop, logger: noop }));
mock.module('../../config/database', () => ({
  prisma: db,
  ensureDatabaseConnection: () => Promise.resolve(),
}));
mock.module('../../config', () => ({
  prisma: db,
  createLogger: () => noop,
  getProjectRoot: () => dir,
}));

const { addMissingColumns } = await import('../../config/desktop-sqlite');
addMissingColumns(raw, 'Theme', themeCreate, dbPath);
const { deleteGoalWithTasks } = await import('./goal-deletion');
const { projectsRoutes } = await import('../../routes/organization/projects');

const app = new Elysia().use(projectsRoutes);
const deleteProject = (id: number) =>
  app.handle(new Request(`http://localhost/projects/${id}`, { method: 'DELETE' }));

afterAll(async () => {
  await db.$disconnect();
  raw.close();
  rmSync(dir, { recursive: true, force: true });
});

beforeEach(async () => {
  raw.exec('DROP TRIGGER IF EXISTS fail_project_delete');
  raw.exec('DROP TRIGGER IF EXISTS fail_theme_update');
  raw.exec('DELETE FROM "Theme"');
  await db.project.deleteMany();
});

/** Two goals, each with one theme. */
async function seed() {
  const goal = await db.project.create({ data: { name: 'ゴールA' } });
  const other = await db.project.create({ data: { name: 'ゴールB' } });
  for (const [id, goalId] of [
    [1, goal.id],
    [2, other.id],
  ]) {
    raw.exec(
      `INSERT INTO "Theme" ("id", "name", "projectId", "updatedAt") VALUES (${id}, 't', ${goalId}, CURRENT_TIMESTAMP)`,
    );
  }
  return { goal, other };
}

const themeGoals = () =>
  (
    raw.query('SELECT "projectId" FROM "Theme" ORDER BY "id"').all() as { projectId: unknown }[]
  ).map((r) => (r.projectId === null ? null : Number(r.projectId)));
const goalCount = () => db.project.count();

describe('a database whose Theme.projectId has no foreign key', () => {
  test('is really without that foreign key', () => {
    expect(oldThemeCreate).not.toContain('projectId');
    const columns = raw.query('PRAGMA table_info("Theme")').all() as { name: string }[];
    expect(columns.map((c) => c.name)).toContain('projectId');
    const keys = raw.query('PRAGMA foreign_key_list("Theme")').all() as { from: string }[];
    expect(keys.map((k) => k.from)).not.toContain('projectId');
  });

  test('goal deletion unlinks themes without a foreign key', async () => {
    const { goal, other } = await seed();
    const result = await deleteGoalWithTasks(goal.id, { cleanUpWorktrees: async () => {} });
    expect(result.outcome).toBe('deleted');
    expect(themeGoals()).toEqual([null, other.id]);
  });

  test('deleting the same goal twice leaves the other theme alone', async () => {
    const { goal, other } = await seed();
    const run = () => deleteGoalWithTasks(goal.id, { cleanUpWorktrees: async () => {} });
    expect((await run()).outcome).toBe('deleted');
    expect((await run()).outcome).toBe('not_found');
    expect(themeGoals()).toEqual([null, other.id]);
  });

  test('DELETE /projects unlinks themes without a foreign key', async () => {
    const { goal, other } = await seed();
    const res = await deleteProject(goal.id);
    expect(res.status).toBe(200);
    expect(themeGoals()).toEqual([null, other.id]);
  });

  test('keeps theme goal when the delete fails', async () => {
    const { goal, other } = await seed();
    raw.exec(
      `CREATE TRIGGER fail_project_delete BEFORE DELETE ON "Project" BEGIN SELECT RAISE(ABORT, 'no'); END`,
    );
    await expect(
      deleteGoalWithTasks(goal.id, { cleanUpWorktrees: async () => {} }),
    ).rejects.toThrow();
    expect((await deleteProject(goal.id)).status).toBe(500);
    expect(themeGoals()).toEqual([goal.id, other.id]);
    expect(await goalCount()).toBe(2);
  });

  test('keeps the goal when unlinking the themes fails', async () => {
    const { goal, other } = await seed();
    raw.exec(
      `CREATE TRIGGER fail_theme_update BEFORE UPDATE ON "Theme" BEGIN SELECT RAISE(ABORT, 'no'); END`,
    );
    await expect(
      deleteGoalWithTasks(goal.id, { cleanUpWorktrees: async () => {} }),
    ).rejects.toThrow();
    expect((await deleteProject(goal.id)).status).toBe(500);
    expect(themeGoals()).toEqual([goal.id, other.id]);
    expect(await goalCount()).toBe(2);
  });
});
