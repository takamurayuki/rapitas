/**
 * goal-task-notice tests
 *
 * Due-date eve/day notices and the next-task notice for goal tasks the person
 * runs themselves, against an in-memory store (no database, no model).
 */
import { describe, it, expect, mock } from 'bun:test';

const noop = () => {};
const noopLogger = { info: noop, warn: noop, error: noop, debug: noop, fatal: noop };
mock.module('../../config/logger', () => ({
  createLogger: () => noopLogger,
  logger: noopLogger,
  getBackendLogFilePath: () => '/tmp/backend.log',
}));

const { isHumanTask, notifyDueGoalTasks, notifyNextGoalTask } = await import('./goal-task-notice');
import type { GoalNotify, GoalTaskStore, NoticeTask } from './goal-task-notice';

const DEV_THEME = { isDevelopment: true, workingDirectory: '/repo' };
/** Local-time dates, the same way the module derives day boundaries. */
const at = (day: number, h = 0, min = 0, month = 11, year = 2026) =>
  new Date(year, month, day, h, min);
const NOW = at(23, 10);

function task(over: Partial<NoticeTask> & { id: number }): NoticeTask {
  return {
    title: `task-${over.id}`,
    status: 'todo',
    parentId: null,
    projectId: 1,
    agentExecutable: false,
    dueDate: null,
    createdAt: at(1),
    theme: { isDevelopment: false, workingDirectory: null },
    subtasks: [],
    ...over,
  };
}

interface Sent {
  type: string;
  title: string;
  message: string;
  link?: string;
}

function harness(tasks: NoticeTask[], opts: { failNotify?: number } = {}) {
  const sent: Sent[] = [];
  const claims: Array<{ id: number; taskId: number; action: string }> = [];
  let failures = opts.failNotify ?? 0;
  let seq = 0;
  const store: GoalTaskStore = {
    // Deliberately unfiltered: the module must apply the day range itself.
    loadDueTasks: async () => tasks,
    loadTask: async (id) => tasks.find((t) => t.id === id) ?? null,
    loadGoal: async (projectId) => ({
      name: '応用情報',
      tasks: tasks.filter((t) => t.projectId === projectId && t.parentId === null),
    }),
    claim: async (taskId, _projectId, action) => {
      if (claims.some((c) => c.taskId === taskId && c.action === action)) return null;
      const id = ++seq;
      claims.push({ id, taskId, action });
      return id;
    },
    hasNoticeSince: async () => false,
    release: async (id) => {
      claims.splice(
        claims.findIndex((c) => c.id === id),
        1,
      );
    },
  };
  const notify: GoalNotify = async (params) => {
    if (failures > 0) {
      failures--;
      throw new Error('notify failed');
    }
    sent.push(params);
  };
  return { sent, claims, deps: { store, notify } };
}

describe('due notices', () => {
  it('scene 1: a task due tomorrow gets one eve notice', async () => {
    const h = harness([task({ id: 1, title: '過去問', dueDate: at(24) })]);
    await notifyDueGoalTasks(NOW, h.deps);
    expect(h.sent).toEqual([
      expect.objectContaining({
        type: 'goal_task_due',
        title: '明日が期限のタスクがあります',
        message: '「過去問」は明日が期限です。次の一手: タスクを開いて最初の一歩を決める',
        link: '/tasks/1?showHeader=true',
      }),
    ]);
    expect(h.claims.map((c) => c.action)).toEqual(['goal_task_due_eve_notified']);
  });

  it('scene 2: a task due today gets one day notice with the oldest open subtask', async () => {
    const h = harness([
      task({
        id: 1,
        dueDate: at(23),
        subtasks: [
          { id: 12, title: '新しい', status: 'todo', createdAt: at(3) },
          { id: 11, title: '第1章を読む', status: 'todo', createdAt: at(2) },
          { id: 10, title: '済み', status: 'done', createdAt: at(1) },
        ],
      }),
    ]);
    await notifyDueGoalTasks(NOW, h.deps);
    expect(h.sent[0].title).toBe('今日が期限のタスクがあります');
    expect(h.sent[0].message).toContain('次の一手: 「第1章を読む」');
    expect(h.claims.map((c) => c.action)).toEqual(['goal_task_due_today_notified']);
  });

  it('checking twice creates one notice', async () => {
    const h = harness([task({ id: 1, dueDate: at(24) })]);
    await notifyDueGoalTasks(NOW, h.deps);
    await notifyDueGoalTasks(NOW, h.deps);
    expect(h.sent).toHaveLength(1);

    const both = harness([task({ id: 1, dueDate: at(24) })]);
    // Like the database: the lookup and the insert are separate round trips, so
    // only running the checks one after another prevents a double send.
    const sentActions = new Set<string>();
    let inserts = 0;
    both.deps.store.claim = async (_taskId, _projectId, action) => {
      const seen = sentActions.has(action);
      await new Promise((resolve) => setTimeout(resolve, 5));
      if (seen) return null;
      sentActions.add(action);
      return ++inserts;
    };
    await Promise.all([notifyDueGoalTasks(NOW, both.deps), notifyDueGoalTasks(NOW, both.deps)]);
    expect(both.sent).toHaveLength(1);
  });

  it('keeps the claim when the sent-notice lookup fails too', async () => {
    const h = harness([task({ id: 1, dueDate: at(24) })], { failNotify: 1 });
    h.deps.store.hasNoticeSince = async () => {
      throw new Error('db down');
    };
    await notifyDueGoalTasks(NOW, h.deps);
    await notifyDueGoalTasks(NOW, h.deps);
    // Unknown whether the row exists: at most once wins over retrying.
    expect(h.sent).toHaveLength(0);
    expect(h.claims).toHaveLength(1);
  });

  it('done task due tomorrow is skipped', async () => {
    const h = harness([
      task({ id: 1, dueDate: at(24), status: 'done' }),
      task({ id: 2, dueDate: at(24), status: 'cancelled' }),
    ]);
    await notifyDueGoalTasks(NOW, h.deps);
    expect(h.sent).toHaveLength(0);
  });

  it('agent tasks get no notice', async () => {
    const tasks = [
      task({ id: 1, dueDate: at(24), agentExecutable: true }),
      task({ id: 2, dueDate: at(23), theme: DEV_THEME }),
    ];
    const h = harness([...tasks, task({ id: 3, status: 'done' })]);
    await notifyDueGoalTasks(NOW, h.deps);
    for (const t of tasks) {
      t.status = 'done';
      await notifyNextGoalTask(t.id, h.deps);
    }
    expect(h.sent).toHaveLength(0);
    // A development theme without a folder cannot run agents, so it is the person's.
    expect(
      isHumanTask(task({ id: 4, theme: { isDevelopment: true, workingDirectory: null } })),
    ).toBe(true);
    expect(isHumanTask(task({ id: 5, theme: null }))).toBe(true);
  });

  it('no due tasks or no goal creates nothing', async () => {
    const h = harness([]);
    await notifyDueGoalTasks(NOW, h.deps);
    const g = harness([
      task({ id: 1 }),
      task({ id: 2, dueDate: at(24), projectId: null }),
      task({ id: 3, status: 'done', projectId: null }),
    ]);
    await notifyDueGoalTasks(NOW, g.deps);
    await notifyNextGoalTask(3, g.deps);
    await notifyNextGoalTask(999, g.deps);
    expect([...h.sent, ...g.sent]).toHaveLength(0);
  });

  it('includes today and tomorrow only', async () => {
    const h = harness([
      task({ id: 1, dueDate: at(23, 0, 0) }),
      task({ id: 2, dueDate: at(24, 23, 59) }),
      task({ id: 3, dueDate: at(25, 0, 0) }),
      task({ id: 4, dueDate: at(22, 23, 59) }),
    ]);
    await notifyDueGoalTasks(NOW, h.deps);
    expect(h.sent.map((s) => s.link)).toEqual([
      '/tasks/1?showHeader=true',
      '/tasks/2?showHeader=true',
    ]);
  });

  it('eve crosses month and year ends', async () => {
    const month = harness([task({ id: 1, dueDate: at(1, 0, 0, 11) })]);
    await notifyDueGoalTasks(at(30, 10, 0, 10), month.deps);
    const year = harness([task({ id: 1, dueDate: at(1, 0, 0, 0, 2027) })]);
    await notifyDueGoalTasks(at(31, 10), year.deps);
    for (const h of [month, year]) {
      expect(h.claims.map((c) => c.action)).toEqual(['goal_task_due_eve_notified']);
    }
  });

  it('eve record does not block the day notice', async () => {
    const h = harness([task({ id: 1, dueDate: at(24) })]);
    await notifyDueGoalTasks(NOW, h.deps);
    await notifyDueGoalTasks(at(24, 9), h.deps);
    expect(h.sent.map((s) => s.title)).toEqual([
      '明日が期限のタスクがあります',
      '今日が期限のタスクがあります',
    ]);
  });

  it('ignores subtasks', async () => {
    const h = harness([
      task({ id: 1, status: 'todo' }),
      task({ id: 2, parentId: 1, dueDate: at(24) }),
      task({ id: 3, parentId: 1, status: 'done' }),
    ]);
    await notifyDueGoalTasks(NOW, h.deps);
    await notifyNextGoalTask(3, h.deps);
    expect(h.sent).toHaveLength(0);
  });

  it('shortens by code points', async () => {
    const h = harness([task({ id: 1, title: '𠮷'.repeat(20), dueDate: at(24) })]);
    await notifyDueGoalTasks(NOW, h.deps);
    expect(h.sent[0].message.startsWith(`「${'𠮷'.repeat(15)}…」`)).toBe(true);
  });

  it('releases the claim when notify fails', async () => {
    const h = harness([task({ id: 1, dueDate: at(24) }), task({ id: 2, dueDate: at(24) })], {
      failNotify: 1,
    });
    await notifyDueGoalTasks(NOW, h.deps);
    expect(h.sent.map((s) => s.link)).toEqual(['/tasks/2?showHeader=true']);
    await notifyDueGoalTasks(NOW, h.deps);
    expect(h.sent.map((s) => s.link)).toEqual([
      '/tasks/2?showHeader=true',
      '/tasks/1?showHeader=true',
    ]);
  });

  it('keeps the claim when the notice row exists despite the failure', async () => {
    const h = harness([task({ id: 1, dueDate: at(24) })], { failNotify: 1 });
    h.deps.store.hasNoticeSince = async () => true;
    await notifyDueGoalTasks(NOW, h.deps);
    await notifyDueGoalTasks(NOW, h.deps);
    expect(h.sent).toHaveLength(0);
    expect(h.claims).toHaveLength(1);
  });

  it('a failed read never throws', async () => {
    const h = harness([task({ id: 1, dueDate: at(24) })]);
    const fail = async () => {
      throw new Error('db down');
    };
    h.deps.store.loadDueTasks = fail;
    h.deps.store.loadTask = fail;
    await notifyDueGoalTasks(NOW, h.deps);
    await notifyNextGoalTask(1, h.deps);
    expect(h.sent).toHaveLength(0);
    expect(h.claims).toHaveLength(0);
  });
});

describe('next task notice', () => {
  const done = task({ id: 1, status: 'done' });

  it('scene 4: announces the next unfinished task', async () => {
    const h = harness([done, task({ id: 2, title: '模試' })]);
    await notifyNextGoalTask(1, h.deps);
    expect(h.sent).toEqual([
      expect.objectContaining({
        type: 'goal_task_next',
        title: '次のタスク',
        message: '次は「模試」です。次の一手: タスクを開いて最初の一歩を決める',
        link: '/tasks/2?showHeader=true',
      }),
    ]);
  });

  it('orders next task by due date then age', async () => {
    const rest = [
      task({ id: 2, createdAt: at(1) }),
      task({ id: 6, dueDate: at(28), createdAt: at(3) }),
      task({ id: 5, dueDate: at(28), createdAt: at(2) }),
      task({ id: 4, dueDate: at(28), createdAt: at(2) }),
    ];
    const order: string[] = [];
    while (rest.length > 0) {
      const h = harness([done, ...rest]);
      await notifyNextGoalTask(1, h.deps);
      const link = h.sent[0].link ?? '';
      order.push(link);
      const id = Number(link.match(/\/tasks\/(\d+)/)?.[1]);
      rest.splice(
        rest.findIndex((t) => t.id === id),
        1,
      );
    }
    expect(order).toEqual([4, 5, 6, 2].map((id) => `/tasks/${id}?showHeader=true`));
  });

  it('scene 4b: announces that every task of the goal is finished', async () => {
    const h = harness([done, task({ id: 2, status: 'cancelled' })]);
    await notifyNextGoalTask(1, h.deps);
    expect(h.sent).toEqual([
      expect.objectContaining({
        type: 'goal_task_next',
        title: 'ゴールのタスクがすべて終わりました',
        message: '「応用情報」のタスクがすべて終わりました',
        link: '/goals/detail?id=1',
      }),
    ]);
  });

  it('stays silent while agent tasks remain', async () => {
    const h = harness([done, task({ id: 2, theme: DEV_THEME })]);
    await notifyNextGoalTask(1, h.deps);
    expect(h.sent).toHaveLength(0);
  });
});
