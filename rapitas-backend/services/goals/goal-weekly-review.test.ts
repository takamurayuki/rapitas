/**
 * goal-weekly-review.test
 *
 * The weekly review against an in-memory store: scenes 1, 2, 4 and 5 of task
 * 2251, plus send failure, concurrency and unreadable data.
 */
import { describe, expect, test } from 'bun:test';
import {
  sendGoalWeeklyReviews,
  type ReviewGoal,
  type ReviewMetadata,
  type ReviewTask,
  type WeeklyReviewStore,
} from './goal-weekly-review';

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
