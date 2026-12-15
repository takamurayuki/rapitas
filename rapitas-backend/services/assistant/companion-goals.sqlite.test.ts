/**
 * companion-goals.sqlite.test
 *
 * Which projects count as a current goal, checked against real SQLite: a fake
 * table would accept any `where` clause.
 */
import { afterAll, describe, expect, mock, test } from 'bun:test';
import { closeDb, db } from '../supervision/answer-records/answer-record.fixture';

mock.module('../../config/database', () => ({
  ensureDatabaseConnection: () => Promise.resolve(),
  prisma: db,
}));

const { readCompanionGoals } = await import('./companion-context');

afterAll(closeDb);

const project = (name: string) => db.project.create({ data: { name } });
const milestone = (projectId: number, name: string, status: string, sortOrder = 0) =>
  db.milestone.create({ data: { projectId, name, status, sortOrder } });
const task = (projectId: number, status: string, themeId?: number) =>
  db.task.create({ data: { title: 't', projectId, status, themeId } });

describe('readCompanionGoals', () => {
  test('keeps projects with an unreached milestone or an unfinished task only', async () => {
    const milestoneOnly = await project('節目だけ');
    await milestone(milestoneOnly.id, '後', 'paused', 2);
    await milestone(milestoneOnly.id, '先', 'open', 1);
    await milestone(milestoneOnly.id, '済み', 'reached', 0);

    const themeless = await project('テーマなし');
    await task(themeless.id, 'todo');

    const themed = await project('テーマあり');
    const theme = await db.theme.create({ data: { name: '学習' } });
    const closedTheme = await db.theme.create({ data: { name: '終了済みテーマ' } });
    await task(themed.id, 'in-progress', theme.id);
    await task(themed.id, 'todo', theme.id);
    await task(themed.id, 'done', closedTheme.id);

    const finished = await project('全部終わり');
    await milestone(finished.id, '達成', 'reached');
    for (const status of ['done', 'completed', 'cancelled', 'archived']) {
      await task(finished.id, status);
    }
    await project('空');

    const goals = await readCompanionGoals(db);

    expect(goals.map((g) => g.name).sort()).toEqual(['テーマあり', 'テーマなし', '節目だけ']);
    const byName = Object.fromEntries(goals.map((g) => [g.name, g]));
    expect(byName['節目だけ'].milestones.map((m) => [m.name, m.paused])).toEqual([
      ['先', false],
      ['後', true],
    ]);
    expect(byName['テーマなし'].themes).toEqual([]);
    expect(byName['テーマあり'].themes).toEqual(['学習']);
    expect(goals[0].name).toBe('節目だけ');
  });
});
