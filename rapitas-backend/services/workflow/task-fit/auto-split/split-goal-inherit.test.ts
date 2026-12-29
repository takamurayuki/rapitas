/**
 * split-goal-inherit.test
 *
 * Task 2223 scenes 4 and 5 on a real SQLite database: the follow-ups of a
 * task-fit split, the planned subtasks and the carve-out follow-up carry the
 * parent's goal (projectId) and milestone, driven through their production
 * entries. Also: the parts of an operator-excluded task wait for it rather
 * than copying its exclusion (2324).
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { installSqliteJuryHarness } from '../../jury-review-run.sqlite.test-helpers';

const { db, dispose } = installSqliteJuryHarness();
// NOTE: The splitter writes instruction.md under the data dir; keep it off ~/.rapitas.
const dataDir = mkdtempSync(join(tmpdir(), 'rapitas-split-goal-'));
const previousDataDir = process.env.RAPITAS_DATA_DIR;
process.env.RAPITAS_DATA_DIR = dataDir;

const { runTaskFitSplit } = await import('./task-fit-split');
const { writeSplitInTransaction } = await import('./task-fit-split-writes');
const { createSubtasksFromPlan } = await import('../../subtask-splitter');
const { carveOutGrowth } = await import('../../plan-growth/plan-carve-out');
const { UNMET_DEPENDENCIES_EXCLUDED } = await import('../../../task/task-dependencies');

afterAll(async () => {
  if (previousDataDir === undefined) delete process.env.RAPITAS_DATA_DIR;
  else process.env.RAPITAS_DATA_DIR = previousDataDir;
  await dispose();
  rmSync(dataDir, { recursive: true, force: true });
});

async function seedGoal() {
  const project = await db.project.create({ data: { name: `goal-${Math.random()}` } });
  const milestone = await db.milestone.create({
    data: { name: 'milestone', projectId: project.id },
  });
  return { projectId: project.id, milestoneId: milestone.id };
}

async function seedParent(link: { projectId?: number; milestoneId?: number }) {
  return db.task.create({
    data: {
      title: `元のタスク ${Math.random()}`,
      description: '元の説明',
      status: 'in-progress',
      workflowStatus: 'research_done',
      acceptanceCriteria: JSON.stringify(['a が通る', 'b が通る']),
      ...link,
    },
  });
}

const part = (id: string, dependsOn: number[] = []) => ({
  title: `${id}の目的 ${Math.random()}`,
  scope: `${id}の範囲`,
  files: [`rapitas-backend/services/${id}/x.ts`],
  purposeIds: [id],
  acceptanceCriteria: [`${id} が通る`],
  dependsOn,
});

const threeParts = () => [part('a'), part('b', [0]), part('c', [0])];

const linksOf = async (ids: number[]) =>
  db.task.findMany({
    where: { id: { in: ids } },
    select: { projectId: true, milestoneId: true },
  });

describe('task-fit split', () => {
  test('runTaskFitSplit follow-ups keep goal and milestone', async () => {
    const link = await seedGoal();
    const parent = await seedParent(link);
    const result = await runTaskFitSplit(parent.id, threeParts());
    expect(result.ok).toBe(true);
    expect(await linksOf(result.followUpTaskIds)).toEqual([link, link]);
  });

  test('writeSplitInTransaction follow-ups keep goal and milestone', async () => {
    const link = await seedGoal();
    const parent = await seedParent(link);
    const written = await db.$transaction((tx) =>
      writeSplitInTransaction(
        tx as unknown as Parameters<typeof writeSplitInTransaction>[0],
        parent.id,
        threeParts(),
        {},
      ),
    );
    expect(await linksOf(written.followUpTaskIds)).toEqual([link, link]);
  });

  // 2324 kept the exclusion copied from 2319 after 2319 merged. Both write paths now make
  // the parts wait for an operator-excluded task, selectable exactly when it is done.
  test.each(['runTaskFitSplit', 'writeSplitInTransaction'])(
    '%s: parts of an excluded task wait for it instead of copying the exclusion',
    async (path) => {
      const parent = await seedParent({});
      await db.task.update({ where: { id: parent.id }, data: { autoRunExcluded: true } });
      const ids =
        path === 'runTaskFitSplit'
          ? (await runTaskFitSplit(parent.id, threeParts())).followUpTaskIds
          : (
              await db.$transaction((tx) =>
                writeSplitInTransaction(
                  tx as unknown as Parameters<typeof writeSplitInTransaction>[0],
                  parent.id,
                  threeParts(),
                  {},
                ),
              )
            ).followUpTaskIds;
      expect(ids).toHaveLength(2);
      const rows = await db.task.findMany({ where: { id: { in: ids } } });
      expect(rows.map((r) => r.autoRunExcluded)).toEqual([false, false]);
      const selectable = () =>
        db.task.count({ where: { id: { in: ids }, ...UNMET_DEPENDENCIES_EXCLUDED } });
      expect(await selectable()).toBe(0);
      await db.task.update({ where: { id: parent.id }, data: { status: 'done' } });
      expect(await selectable()).toBe(2);
    },
  );

  test('a mismatched parent is copied as is', async () => {
    const own = await seedGoal();
    const other = await seedGoal();
    const link = { projectId: own.projectId, milestoneId: other.milestoneId };
    const parent = await seedParent(link);
    const result = await runTaskFitSplit(parent.id, threeParts());
    expect(result.ok).toBe(true);
    expect(await linksOf(result.followUpTaskIds)).toEqual([link, link]);
  });
});

describe('subtask split', () => {
  test('createSubtasksFromPlan children keep goal and milestone', async () => {
    const link = await seedGoal();
    const parent = await seedParent(link);
    const planned = (order: number) => ({
      order,
      title: `サブ${order}`,
      instructions: ['直す'],
      scope: ['a.ts'],
      acceptanceCriteria: ['通る'],
      dependsOn: [],
      estimatedFiles: 1,
      constraints: [],
    });
    const result = await createSubtasksFromPlan(parent.id, {
      shouldSplit: true,
      subtasks: [planned(1), planned(2)],
    } as unknown as Parameters<typeof createSubtasksFromPlan>[1]);
    expect(result.error).toBeUndefined();
    expect(await linksOf(result.subtaskIds)).toEqual([link, link]);
  });
});

describe('carve-out', () => {
  test('carveOutGrowth follow-up keeps goal and milestone', async () => {
    const link = await seedGoal();
    const parent = await seedParent(link);
    const result = await carveOutGrowth({
      taskId: parent.id,
      fromStatus: 'research_done',
      expectedUpdatedAt: parent.updatedAt,
      sha256: 'sha',
      baselineFiles: ['a.ts'],
      addedFiles: ['b.ts'],
      origin: { kind: 'none', label: null, text: '' },
      redispatch: false,
      language: 'ja',
    });
    if (result.result !== 'carved') throw new Error(result.result);
    expect(await linksOf(result.followUpTaskIds)).toEqual([link]);
  });
});
