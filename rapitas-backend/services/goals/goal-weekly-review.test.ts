/**
 * goal-weekly-review.test
 *
 * The weekly review against an in-memory store: scenes 1, 2, 4 and 5 of task
 * 2251, plus send failure, concurrency and unreadable data.
 */
import { describe, expect, mock, test } from 'bun:test';
import type {
  ReviewGoal,
  ReviewMetadata,
  ReviewTask,
  WeeklyReviewStore,
} from './goal-weekly-review';

const errors: unknown[][] = [];
// Copied before mocking: the module namespace is live and would point back at the mock.
const actualLogger = { ...(await import('../../config/logger')) };
mock.module('../../config/logger', () => ({
  ...actualLogger,
  createLogger: (name: string) => ({
    ...actualLogger.createLogger(name),
    error: (...args: unknown[]) => errors.push(args),
  }),
}));
const { sendGoalWeeklyReviews } = await import('./goal-weekly-review');

/** Friday 10:00 JST. */
const NOW = new Date('2026-12-18T10:00:00+09:00');
const at = (day: number) => new Date(2026, 11, day);

function task(id: number, over: Partial<ReviewTask> = {}): ReviewTask {
  return {
    id,
    title: `t${id}`,
    status: 'todo',
    parentId: null,
    agentExecutable: false,
    theme: null,
    dueDate: null,
    completedAt: null,
    ...over,
  };
}

const goal = (tasks: ReviewTask[], over: Partial<ReviewGoal> = {}): ReviewGoal => ({
  id: 3,
  name: '試験に合格',
  workspaceId: 4,
  tasks,
  milestones: [],
  ...over,
});

function setup(goals: ReviewGoal[]) {
  const records: Array<{ id: number; goalId: number; workspaceId: number | null }> = [];
  const metadata: ReviewMetadata[] = [];
  const notices: Array<Record<string, unknown>> = [];
  let nextId = 1;
  const store: WeeklyReviewStore = {
    loadUnreviewedGoals: async () => goals.filter((g) => !records.some((r) => r.goalId === g.id)),
    record: async (goalId, workspaceId, data) => {
      records.push({ id: nextId, goalId, workspaceId });
      metadata.push(data);
      return nextId++;
    },
    hasNoticeSince: async () => false,
    release: async (id) => {
      records.splice(
        records.findIndex((r) => r.id === id),
        1,
      );
    },
  };
  const notify = async (params: Record<string, unknown>) => {
    notices.push(params);
  };
  return { records, metadata, notices, deps: { store, notify } };
}

describe('sendGoalWeeklyReviews', () => {
  test('場面1: 超過が無ければ知らせだけ', async () => {
    const done = task(2, { status: 'done', completedAt: new Date('2026-12-15T12:00:00+09:00') });
    const old = task(3, { status: 'done', completedAt: new Date('2026-12-13T23:00:00+09:00') });
    const s = setup([goal([task(1), done, old])]);
    await sendGoalWeeklyReviews(NOW, s.deps);
    expect(s.notices).toEqual([
      expect.objectContaining({
        type: 'goal_weekly_review',
        link: '/goals/detail?id=3',
        message: '「試験に合格」期限を過ぎた未完了0件、今週の完了1件。',
      }),
    ]);
    expect(s.metadata[0]).toEqual({ weekStart: '2026-12-14', overdueCount: 0, completedCount: 1 });
  });

  test('場面2: 超過があれば知らせと下書きを出し、期限は変えない', async () => {
    const overdue = task(1, { dueDate: at(10) });
    const s = setup([goal([overdue])]);
    await sendGoalWeeklyReviews(NOW, s.deps);
    expect(s.notices[0]?.message).toContain('期限を過ぎた未完了1件');
    expect(s.notices[0]?.message).toContain('組み直しの案を確認できます');
    expect(s.metadata[0]?.draft?.changes).toEqual([
      { taskId: 1, title: 't1', from: at(10).toISOString(), to: at(18).toISOString() },
    ]);
    expect(s.records[0]?.workspaceId).toBe(4);
    expect(overdue.dueDate).toEqual(at(10));
  });

  test('場面4: 同じ週は増えない', async () => {
    const goals = [goal([task(1)])];
    const s = setup(goals);
    await sendGoalWeeklyReviews(NOW, s.deps);
    goals[0].tasks.push(task(2, { dueDate: at(1) }));
    await sendGoalWeeklyReviews(new Date('2026-12-19T10:00:00+09:00'), s.deps);
    expect(s.notices).toHaveLength(1);
    expect(s.records).toHaveLength(1);
  });

  test('場面5: 未完了が無ければ何も出さない', async () => {
    const s = setup([goal([task(1, { status: 'done', completedAt: NOW })]), goal([], { id: 9 })]);
    await sendGoalWeeklyReviews(NOW, s.deps);
    expect(s.notices).toHaveLength(0);
    expect(s.records).toHaveLength(0);
  });

  test('人が進める親タスクだけを数える', async () => {
    const agent = task(1, { agentExecutable: true, dueDate: at(1) });
    const dev = task(2, { theme: { isDevelopment: true, workingDirectory: 'C:/x' } });
    const child = task(3, { parentId: 1, dueDate: at(1) });
    const s = setup([goal([agent, dev, child])]);
    await sendGoalWeeklyReviews(NOW, s.deps);
    expect(s.notices).toHaveLength(0);
  });

  test('does nothing outside the review window', async () => {
    const s = setup([goal([task(1)])]);
    await sendGoalWeeklyReviews(new Date('2026-12-17T10:00:00+09:00'), s.deps);
    expect(s.notices).toHaveLength(0);
  });

  test('two simultaneous checks send once', async () => {
    const s = setup([goal([task(1)])]);
    await Promise.all([sendGoalWeeklyReviews(NOW, s.deps), sendGoalWeeklyReviews(NOW, s.deps)]);
    expect(s.notices).toHaveLength(1);
  });

  test('送信失敗後の次の回で1回だけ送る', async () => {
    const s = setup([goal([task(1)])]);
    let fail = true;
    const notify = async (params: Record<string, unknown>) => {
      if (fail) throw new Error('down');
      await s.deps.notify(params);
    };
    await sendGoalWeeklyReviews(NOW, { ...s.deps, notify });
    expect(s.records).toHaveLength(0);
    fail = false;
    await sendGoalWeeklyReviews(NOW, { ...s.deps, notify });
    await sendGoalWeeklyReviews(NOW, { ...s.deps, notify });
    expect(s.notices).toHaveLength(1);
  });

  test('keeps the record when the notice row exists or cannot be checked', async () => {
    for (const hasNoticeSince of [
      async () => true,
      async () => {
        throw new Error('down');
      },
    ]) {
      const s = setup([goal([task(1)])]);
      await sendGoalWeeklyReviews(NOW, {
        store: { ...s.deps.store, hasNoticeSince },
        notify: async () => {
          throw new Error('broadcast failed');
        },
      });
      expect(s.records).toHaveLength(1);
    }
  });

  test('one failing goal does not stop the next one, and a failed read never throws', async () => {
    const s = setup([goal([task(1)]), goal([task(2)], { id: 8 })]);
    const record: WeeklyReviewStore['record'] = async (goalId, ...rest) => {
      if (goalId === 3) throw new Error('write failed');
      return s.deps.store.record(goalId, ...rest);
    };
    await sendGoalWeeklyReviews(NOW, { ...s.deps, store: { ...s.deps.store, record } });
    expect(s.records.map((r) => r.goalId)).toEqual([8]);
    const loadUnreviewedGoals = async (): Promise<ReviewGoal[]> => {
      throw new Error('read failed');
    };
    await sendGoalWeeklyReviews(NOW, {
      ...s.deps,
      store: { ...s.deps.store, loadUnreviewedGoals },
    });
  });

  test('長いゴール名は壊さず省略する', async () => {
    const s = setup([goal([task(1)], { name: '🎯'.repeat(16) })]);
    await sendGoalWeeklyReviews(NOW, s.deps);
    expect(s.notices[0]?.message).toStartWith(`「${'🎯'.repeat(15)}…」`);
  });
});

describe('sendGoalWeeklyReviews の種類ごとの行', () => {
  const BASE = '「試験に合格」期限を過ぎた未完了0件、今週の完了0件。';
  const kind = (id: string, name: string, passingScore = 60) => ({
    id,
    name,
    passingScore,
    maxScore: 100,
  });
  const config = (...kinds: unknown[]) => ({ kindsJson: JSON.stringify(kinds) });
  const result = (id: number, kindId: string, score: number, solvedOn = '2026-12-10') => ({
    id,
    kindId,
    score,
    solvedOn,
  });

  async function messages(...goals: ReviewGoal[]) {
    errors.length = 0;
    const s = setup(goals);
    await sendGoalWeeklyReviews(NOW, s.deps);
    return s.notices.map((n) => n.message);
  }

  test('種類ごとに1行を設定順に足す', async () => {
    const studied = goal([task(1)], {
      studyConfig: config(kind('b', '科目B'), kind('a', '科目A')),
      studyResults: [result(1, 'a', 62)],
    });
    expect(await messages(studied)).toEqual([
      `${BASE}\n科目B: まだ結果がありません（合格ライン60点）\n科目A: 直近62点（合格ライン60点）`,
    ]);
  });

  test('組み直しの案内の後に行を足す', async () => {
    const studied = goal([task(1, { dueDate: at(10) })], {
      studyConfig: config(kind('a', '科目A')),
    });
    const [message] = await messages(studied);
    expect(message).toEndWith(
      '組み直しの案を確認できます\n科目A: まだ結果がありません（合格ライン60点）',
    );
  });

  test('学習の設定が無ければ本文は変わらない', async () => {
    expect(await messages(goal([task(1)]))).toEqual([BASE]);
    expect(await messages(goal([task(1)], { studyConfig: null, studyResults: [] }))).toEqual([
      BASE,
    ]);
    expect(errors).toHaveLength(0);
  });

  test('種類が0件なら行を足さない', async () => {
    expect(await messages(goal([task(1)], { studyConfig: config() }))).toEqual([BASE]);
  });

  test('0点と長い種類名をそのまま出す', async () => {
    const name = '長'.repeat(50);
    const studied = goal([task(1)], {
      studyConfig: config(kind('a', name, 0)),
      studyResults: [result(1, 'a', 0)],
    });
    expect(await messages(studied)).toEqual([`${BASE}\n${name}: 直近0点（合格ライン0点）`]);
  });

  test('直近は解いた日と id が新しい1件', async () => {
    const studied = goal([task(1)], {
      studyConfig: config(kind('a', '科目A')),
      studyResults: [
        result(2, 'a', 70, '2026-12-12'),
        result(3, 'a', 80, '2026-12-12'),
        result(9, 'a', 10, '2026-12-01'),
        result(10, 'removed', 99, '2026-12-17'),
      ],
    });
    expect(await messages(studied)).toEqual([`${BASE}\n科目A: 直近80点（合格ライン60点）`]);
  });

  test('種類名の改行は空白にする', async () => {
    const studied = goal([task(1)], { studyConfig: config(kind('a', '科目\r\nA\n🎯')) });
    expect(await messages(studied)).toEqual([
      `${BASE}\n科目 A 🎯: まだ結果がありません（合格ライン60点）`,
    ]);
  });

  test('壊れた学習の設定は行を省いて記録する', async () => {
    const broken = [
      '{',
      '{}',
      '[{}]',
      '[null]',
      JSON.stringify([{ id: 1, name: 'x', passingScore: 1 }]),
      JSON.stringify([{ id: 'a', name: 1, passingScore: 1 }]),
      JSON.stringify([{ id: 'a', name: 'x', passingScore: '1' }]),
    ];
    const next = goal([task(2)], { id: 8, studyConfig: config(kind('a', '科目A')) });
    for (const kindsJson of broken) {
      const bad = goal([task(1)], { studyConfig: { kindsJson } });
      expect(await messages(bad, next)).toEqual([
        BASE,
        `${BASE}\n科目A: まだ結果がありません（合格ライン60点）`,
      ]);
      expect(errors).toHaveLength(1);
      expect(errors[0]?.[0]).toMatchObject({ goalId: 3 });
    }
  });

  test('未完了が無ければ種類があっても送らない', async () => {
    const finished = goal([task(1, { status: 'done', completedAt: NOW })], {
      studyConfig: { kindsJson: '{' },
    });
    expect(await messages(finished)).toEqual([]);
    expect(errors).toHaveLength(0);
  });
});
