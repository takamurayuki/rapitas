/**
 * companion-goals.sqlite.test
 *
 * Which projects count as a current goal and how far along each one is, checked
 * against real SQLite: a fake table would accept any `where` clause.
 */
import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { closeDb, db, resetDb } from '../supervision/answer-records/answer-record.fixture';

mock.module('../../config/database', () => ({
  ensureDatabaseConnection: () => Promise.resolve(),
  prisma: db,
}));

const { buildCompanionContext, readCompanionGoals } = await import('./companion-context');

beforeEach(async () => {
  await resetDb();
  await db.project.deleteMany();
});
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

const day = (iso: string) => new Date(`${iso}T00:00:00Z`);
const linked = (data: {
  projectId?: number;
  milestoneId?: number;
  parentId?: number;
  status?: string;
  updatedAt?: Date;
}) => db.task.create({ data: { title: 't', ...data } });
const reflection = (projectId: number, weekStart: string, rating: number, createdAt: Date) =>
  db.goalReflection.create({ data: { projectId, weekStart, rating, createdAt } });

describe('goal progress', () => {
  test('puts all four progress items into the companion context', async () => {
    const goal = await project('資格に合格');
    await milestone(goal.id, '申し込み', 'reached', 0);
    const morning = await milestone(goal.id, '午前を固める', 'open', 1);
    await milestone(goal.id, '模試', 'open', 2);
    await linked({ milestoneId: morning.id, status: 'done', updatedAt: day('2026-12-20') });
    await linked({ milestoneId: morning.id, status: 'todo', updatedAt: day('2026-12-01') });
    await reflection(goal.id, '2026-12-14', 4, day('2026-12-15'));

    const text = await buildCompanionContext();

    expect(text).toContain(
      '- 目標「資格に合格」（節目到達 1/3、最終活動 2026-12-20、週の評価 4/5・2026-12-14の週）',
    );
    expect(text).toContain('  - 節目「午前を固める」（タスク完了 1/2）');
    expect(text).toContain('  - 節目「模試」（タスク完了 0/0）');
  });

  test('shows zero counts and なし when nothing is recorded', async () => {
    const bare = await project('記録なし');
    await milestone(bare.id, '最初', 'open');
    const taskOnly = await project('節目なし');
    await linked({ projectId: taskOnly.id, updatedAt: day('2026-12-02') });

    const text = await buildCompanionContext();

    expect(text).toContain('- 目標「記録なし」（節目到達 0/1');
    expect(text).toContain('最終活動 なし、週の評価 なし');
    expect(text).toContain('  - 節目「最初」（タスク完了 0/0）');
    expect(text).toContain(
      '- 目標「節目なし」（節目到達 0/0、最終活動 2026-12-02、週の評価 なし）',
    );
  });

  test('keeps the five most recently active goals, milestones first', async () => {
    // Created newest activity first, so the project update order says the opposite.
    for (const n of [4, 3, 2, 1, 0]) {
      const goal = await project(`節目あり${n}`);
      const m = await milestone(goal.id, 'm', 'open');
      if (n > 0) await linked({ milestoneId: m.id, updatedAt: day(`2026-12-0${n}`) });
    }
    const taskOnly = await project('タスクだけ');
    await linked({ projectId: taskOnly.id, updatedAt: day('2026-12-20') });

    const goals = await readCompanionGoals(db);

    expect(goals.map((g) => g.name)).toEqual([4, 3, 2, 1, 0].map((n) => `節目あり${n}`));
  });

  test('keeps five unreached milestones and counts them all', async () => {
    const goal = await project('長い道');
    await milestone(goal.id, '済み', 'reached', 0);
    for (const n of [6, 5, 4, 3, 2, 1]) {
      await milestone(goal.id, `節目${n}`, n === 2 ? 'paused' : 'open', n);
    }

    const [read] = await readCompanionGoals(db);

    expect(read.milestones.map((m) => m.name)).toEqual([1, 2, 3, 4, 5].map((n) => `節目${n}`));
    expect(read.progress).toMatchObject({ reached: 1, total: 7 });
  });

  test('counts milestone tasks as the goal screen does', async () => {
    const goal = await project('数え方');
    const m = await milestone(goal.id, 'm', 'open');
    const parent = await linked({ milestoneId: m.id, status: 'done' });
    await linked({ milestoneId: m.id, status: 'completed' });
    await linked({ milestoneId: m.id, status: 'todo' });
    await linked({ milestoneId: m.id, parentId: parent.id, status: 'done' });

    const [read] = await readCompanionGoals(db);

    expect(read.milestones[0].tasks).toEqual({ done: 1, total: 3 });
  });

  test('takes the last activity from linked tasks and reflection creation', async () => {
    const goal = await project('動き');
    const m = await milestone(goal.id, 'm', 'open');
    const parent = await linked({ projectId: goal.id, updatedAt: day('2026-12-01') });
    const last = async () => (await readCompanionGoals(db))[0].progress?.lastActivity;

    await db.goalReflection.create({
      data: {
        projectId: goal.id,
        weekStart: '2026-11-30',
        rating: 3,
        createdAt: day('2026-12-02'),
        updatedAt: day('2026-12-22'),
      },
    });
    expect(await last()).toEqual(day('2026-12-02'));

    await linked({ milestoneId: m.id, updatedAt: day('2026-12-05') });
    expect(await last()).toEqual(day('2026-12-05'));

    await linked({ projectId: goal.id, parentId: parent.id, updatedAt: day('2026-12-10') });
    expect(await last()).toEqual(day('2026-12-10'));
  });

  test('shows the rating of the latest week', async () => {
    const goal = await project('振り返り');
    await milestone(goal.id, 'm', 'open');
    await reflection(goal.id, '2026-12-14', 4, day('2026-12-15'));
    await reflection(goal.id, '2026-12-07', 2, day('2026-12-21'));

    expect(await buildCompanionContext()).toContain('週の評価 4/5・2026-12-14の週');
  });

  test('writes the last activity as a Japan date', async () => {
    const goal = await project('日付');
    await linked({ projectId: goal.id, updatedAt: new Date('2026-12-20T15:00:00Z') });

    expect(await buildCompanionContext()).toContain('最終活動 2026-12-21');
  });
});
