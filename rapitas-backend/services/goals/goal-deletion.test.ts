/**
 * goal-deletion.test
 *
 * Deleting a goal against real SQLite: the goal, its milestones and every task
 * linked to it go together or not at all, each task through the same trash and
 * measurement path as a single task delete. The failure case plants a trigger
 * in the database so the last write fails after the others succeeded.
 */
import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PrismaClient } from '../../generated/prisma-sqlite';
import { SQLITE_INIT_SQL } from '../../src/generated/sqlite-init-sql';

const dir = mkdtempSync(join(tmpdir(), 'rapitas-t2178-goal-delete-'));
const dbPath = join(dir, 'test.db');
const raw = new Database(dbPath);
raw.exec(SQLITE_INIT_SQL);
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

const { deleteGoalWithTasks, previewGoalDeletion } = await import('./goal-deletion');
const { restoreFromTrash } = await import('../task/task-trash');

afterAll(async () => {
  await db.$disconnect();
  raw.close();
  rmSync(dir, { recursive: true, force: true });
});

beforeEach(async () => {
  raw.exec('DROP TRIGGER IF EXISTS fail_project_delete');
  raw.exec('DROP TRIGGER IF EXISTS fail_event_insert');
  await db.timelineEvent.deleteMany();
  await db.deletedTask.deleteMany();
  await db.task.deleteMany();
  await db.milestone.deleteMany();
  await db.project.deleteMany();
});

/** A goal with two milestones and four tasks (one is a subtask). */
async function seedGoal() {
  const goal = await db.project.create({ data: { name: 'ゴールA' } });
  const m1 = await db.milestone.create({ data: { name: '節目1', projectId: goal.id } });
  const m2 = await db.milestone.create({ data: { name: '節目2', projectId: goal.id } });
  const t1 = await db.task.create({
    data: { title: 't1', projectId: goal.id, milestoneId: m1.id },
  });
  await db.task.create({ data: { title: 't2', projectId: goal.id, milestoneId: m2.id } });
  await db.task.create({ data: { title: 't3', projectId: goal.id } });
  const sub = await db.task.create({
    data: { title: 'sub', projectId: goal.id, milestoneId: m1.id, parentId: t1.id },
  });
  return { goal, t1, sub };
}

const counts = async () => ({
  projects: await db.project.count(),
  milestones: await db.milestone.count(),
  tasks: await db.task.count(),
  trash: await db.deletedTask.count(),
  events: await db.timelineEvent.count(),
});

describe('deleteGoalWithTasks', () => {
  test('deletes tasks linked via project and milestone, then the milestones and the goal', async () => {
    const { goal } = await seedGoal();
    const preview = await previewGoalDeletion(goal.id);
    expect(preview).toMatchObject({ milestones: 2, tasks: 4, protectedCount: 0 });

    const result = await deleteGoalWithTasks(goal.id, { cleanUpWorktrees: async () => {} });

    expect(result).toEqual({ outcome: 'deleted', milestones: 2, tasks: 4 });
    const after = await counts();
    expect(after).toMatchObject({ projects: 0, milestones: 0, tasks: 0 });
    // One trash copy per top-level task; the subtask rides inside its parent's copy.
    expect(after.trash).toBe(3);
    // One measurement snapshot per top-level task, written in the same transaction.
    expect(after.events).toBe(3);
  });

  test('deletes a goal with no milestones or tasks', async () => {
    const goal = await db.project.create({ data: { name: '空' } });
    expect(await previewGoalDeletion(goal.id)).toMatchObject({ milestones: 0, tasks: 0 });
    expect(await deleteGoalWithTasks(goal.id)).toEqual({
      outcome: 'deleted',
      milestones: 0,
      tasks: 0,
    });
    expect((await counts()).projects).toBe(0);
  });

  test('rejects when a top-level task is protected', async () => {
    const { goal, t1 } = await seedGoal();
    await db.task.update({ where: { id: t1.id }, data: { isProtected: true } });
    const before = await counts();

    const result = await deleteGoalWithTasks(goal.id, { cleanUpWorktrees: async () => {} });

    expect(result).toEqual({ outcome: 'protected', protectedCount: 1 });
    expect(await counts()).toEqual(before);
  });

  test('rejects when only a subtask is protected', async () => {
    const { goal, sub } = await seedGoal();
    await db.task.update({ where: { id: sub.id }, data: { isProtected: true } });
    const before = await counts();

    const result = await deleteGoalWithTasks(goal.id);

    expect(result).toEqual({ outcome: 'protected', protectedCount: 1 });
    expect(await counts()).toEqual(before);
  });

  test('rolls back everything when a write fails', async () => {
    const { goal } = await seedGoal();
    const before = await counts();
    raw.exec(
      "CREATE TRIGGER fail_project_delete BEFORE DELETE ON Project BEGIN SELECT RAISE(ABORT, 'boom'); END",
    );
    let cleaned = false;

    await expect(
      deleteGoalWithTasks(goal.id, {
        cleanUpWorktrees: async () => {
          cleaned = true;
        },
      }),
    ).rejects.toThrow();

    // Trash copies, measurement events, task deletes: none of it survives.
    expect(await counts()).toEqual(before);
    expect(cleaned).toBe(false);
  });

  test('cleans worktrees only after the commit, and a failing cleanup does not undo it', async () => {
    const { goal } = await seedGoal();
    const seen: number[] = [];

    const result = await deleteGoalWithTasks(goal.id, {
      cleanUpWorktrees: async (ids) => {
        // The rows are already gone when the filesystem work starts.
        seen.push(await db.project.count());
        seen.push(ids.length);
        throw new Error('stubborn directory');
      },
    });

    expect(result.outcome).toBe('deleted');
    expect(seen).toEqual([0, 3]);
  });

  test('returns not_found for an unknown goal, and for a second delete', async () => {
    expect(await deleteGoalWithTasks(999_999)).toEqual({ outcome: 'not_found' });
    const goal = await db.project.create({ data: { name: 'x' } });
    await deleteGoalWithTasks(goal.id);
    expect(await deleteGoalWithTasks(goal.id)).toEqual({ outcome: 'not_found' });
    expect(await previewGoalDeletion(goal.id)).toBeNull();
  });

  test('restores without dangling project and milestone', async () => {
    const { goal } = await seedGoal();
    await deleteGoalWithTasks(goal.id, { cleanUpWorktrees: async () => {} });
    const trash = await db.deletedTask.findMany({ where: { title: 't1' } });
    expect(trash).toHaveLength(1);

    const restored = await restoreFromTrash(trash[0].id);

    expect(restored).not.toBeNull();
    const task = await db.task.findUnique({ where: { id: restored!.id } });
    expect(task).toMatchObject({ title: 't1', projectId: null, milestoneId: null });
    // The subtask came back under it, also without a dangling reference.
    const sub = await db.task.findFirst({ where: { parentId: restored!.id } });
    expect(sub).toMatchObject({ title: 'sub', projectId: null, milestoneId: null });
  });
});

describe('deleteGoalWithTasks: everything the cascade reaches', () => {
  /** A goal with one linked parent and, under it, descendants that name no goal. */
  async function seedTree() {
    const goal = await db.project.create({ data: { name: '木' } });
    const parent = await db.task.create({ data: { title: 'parent', projectId: goal.id } });
    const child = await db.task.create({ data: { title: 'child', parentId: parent.id } });
    const grandchild = await db.task.create({ data: { title: 'grand', parentId: child.id } });
    return { goal, parent, child, grandchild };
  }

  test('rejects when an unlinked subtask is protected', async () => {
    const { goal, child } = await seedTree();
    await db.task.update({ where: { id: child.id }, data: { isProtected: true } });
    const before = await counts();

    expect(await previewGoalDeletion(goal.id)).toMatchObject({ tasks: 3, protectedCount: 1 });
    expect(await deleteGoalWithTasks(goal.id)).toEqual({ outcome: 'protected', protectedCount: 1 });
    expect(await counts()).toEqual(before);
  });

  test('rejects when a grandchild is protected', async () => {
    const { goal, grandchild } = await seedTree();
    await db.task.update({ where: { id: grandchild.id }, data: { isProtected: true } });
    const before = await counts();

    expect(await deleteGoalWithTasks(goal.id)).toEqual({ outcome: 'protected', protectedCount: 1 });
    expect(await counts()).toEqual(before);
  });

  test('counts and deletes children linked to another goal', async () => {
    const { goal, parent } = await seedTree();
    const other = await db.project.create({ data: { name: '別' } });
    await db.task.create({
      data: { title: 'elsewhere', parentId: parent.id, projectId: other.id },
    });

    const result = await deleteGoalWithTasks(goal.id, { cleanUpWorktrees: async () => {} });

    expect(result).toEqual({ outcome: 'deleted', milestones: 0, tasks: 4 });
    expect(await db.task.count()).toBe(0);
    expect(await db.project.count()).toBe(1);
  });

  test('preview count equals deleted count with descendants', async () => {
    const { goal } = await seedTree();
    const preview = await previewGoalDeletion(goal.id);
    const result = await deleteGoalWithTasks(goal.id, { cleanUpWorktrees: async () => {} });
    expect(result).toMatchObject({ outcome: 'deleted', tasks: preview!.tasks });
    expect(preview!.tasks).toBe(3);
  });

  test('closure terminates on cyclic parent links', async () => {
    const goal = await db.project.create({ data: { name: '輪' } });
    const a = await db.task.create({ data: { title: 'a', projectId: goal.id } });
    const b = await db.task.create({ data: { title: 'b', parentId: a.id } });
    await db.task.update({ where: { id: a.id }, data: { parentId: b.id } });

    expect(await previewGoalDeletion(goal.id)).toMatchObject({ tasks: 2 });
    const result = await deleteGoalWithTasks(goal.id, { cleanUpWorktrees: async () => {} });
    expect(result).toMatchObject({ outcome: 'deleted', tasks: 2 });
    expect(await db.task.count()).toBe(0);
  });

  test('rolls back everything when measurement snapshot fails', async () => {
    const { goal } = await seedTree();
    const before = await counts();
    raw.exec(
      "CREATE TRIGGER fail_event_insert BEFORE INSERT ON TimelineEvent BEGIN SELECT RAISE(ABORT, 'boom'); END",
    );
    try {
      await expect(deleteGoalWithTasks(goal.id)).rejects.toThrow();
    } finally {
      raw.exec('DROP TRIGGER IF EXISTS fail_event_insert');
    }
    expect(await counts()).toEqual(before);
  });

  test('single task delete still succeeds when snapshot fails', async () => {
    const { parent } = await seedTree();
    raw.exec(
      "CREATE TRIGGER fail_event_insert BEFORE INSERT ON TimelineEvent BEGIN SELECT RAISE(ABORT, 'boom'); END",
    );
    try {
      const { deleteTaskWithTrash } = await import('../task/task-deletion');
      expect(await deleteTaskWithTrash(parent.id, 'user')).toMatchObject({ outcome: 'deleted' });
    } finally {
      raw.exec('DROP TRIGGER IF EXISTS fail_event_insert');
    }
    expect(await db.task.findUnique({ where: { id: parent.id } })).toBeNull();
  });
});

describe('deleteGoalWithTasks: a task that appears after the first scan', () => {
  test('rejects when a protected subtask is added after the first scan', async () => {
    const goal = await db.project.create({ data: { name: '割り込み' } });
    const parent = await db.task.create({ data: { title: 'p', projectId: goal.id } });
    const before = await counts();

    // Injects a protected child inside the delete's own transaction, just
    // before the second scan of the goal's tasks (identified by its OR filter).
    const realTransaction = db.$transaction.bind(db) as (
      fn: (tx: typeof db) => Promise<unknown>,
      opts?: unknown,
    ) => Promise<unknown>;
    let scans = 0;
    (db as unknown as { $transaction: unknown }).$transaction = (
      fn: (tx: typeof db) => Promise<unknown>,
      opts?: unknown,
    ) =>
      realTransaction((tx) => {
        const task = new Proxy(tx.task, {
          get(target, key) {
            const value = Reflect.get(target, key) as unknown;
            if (key !== 'findMany' || typeof value !== 'function') {
              return typeof value === 'function' ? value.bind(target) : value;
            }
            return async (args: { where?: { OR?: unknown } }) => {
              if (args?.where?.OR && ++scans === 2) {
                await tx.task.create({
                  data: { title: 'late', parentId: parent.id, isProtected: true },
                });
              }
              return (value as (a: unknown) => Promise<unknown>).call(target, args);
            };
          },
        });
        return fn(new Proxy(tx, { get: (t, k) => (k === 'task' ? task : Reflect.get(t, k)) }));
      }, opts);

    try {
      const result = await deleteGoalWithTasks(goal.id, { cleanUpWorktrees: async () => {} });
      expect(result).toEqual({ outcome: 'protected', protectedCount: 1 });
    } finally {
      (db as unknown as { $transaction: unknown }).$transaction = realTransaction;
    }
    expect(scans).toBe(2);
    // The injected row was created inside the rolled-back/never-committed transaction path.
    expect((await counts()).tasks).toBeGreaterThanOrEqual(before.tasks);
    expect(await db.project.count()).toBe(1);
    expect(await db.task.findUnique({ where: { id: parent.id } })).not.toBeNull();
  });
});
