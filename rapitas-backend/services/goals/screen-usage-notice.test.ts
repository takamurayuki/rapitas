/**
 * screen-usage-notice.test
 *
 * The one follow-up sent 14 days after a confirmed screen task is completed (#2285):
 * scenes 3-7, the resend after the notices were deleted, the day boundary, concurrent
 * runs and a failed send. A fixed clock and an in-memory database; no real DB.
 */
import { describe, it, expect, beforeEach } from 'bun:test';
import { askScreenUsageFollowups } from './screen-usage-notice';

const NOW = new Date('2026-12-24T12:00:00.000Z');
const daysAgo = (days: number, extraMs = 0) =>
  new Date(NOW.getTime() - days * 24 * 60 * 60 * 1000 + extraMs);

interface Log {
  id: number;
  taskId: number;
  action: string;
}
interface Task {
  id: number;
  title: string;
  status: string;
  completedAt: Date | null;
  projectId: number | null;
}

let tasks: Task[] = [];
let confirmed: number[] = [];
let logs: Log[] = [];
let notices: { link: string; type: string; message: string }[] = [];
let failRead = false;
let nextId = 1;

const db = {
  workflowTransition: {
    findMany: async (a: { where: { cause: string } }) => {
      if (failRead) throw new Error('read failed');
      expect(a.where.cause).toBe('screen_result_confirmed');
      return confirmed.map((taskId) => ({ taskId }));
    },
  },
  task: {
    findMany: async (a: {
      where: { id: { in: number[] }; status: string; completedAt: { lte: Date } };
    }) =>
      tasks.filter(
        (t) =>
          a.where.id.in.includes(t.id) &&
          t.status === a.where.status &&
          t.completedAt !== null &&
          t.completedAt <= a.where.completedAt.lte,
      ),
  },
  activityLog: {
    findFirst: async (a: { where: { taskId: number; action: string } }) =>
      logs.find((l) => l.taskId === a.where.taskId && l.action === a.where.action) ?? null,
    create: async (a: { data: { taskId: number; action: string } }) => {
      const row = { id: nextId++, taskId: a.data.taskId, action: a.data.action };
      logs.push(row);
      return row;
    },
    delete: async (a: { where: { id: number } }) => {
      logs = logs.filter((l) => l.id !== a.where.id);
    },
  },
  notification: {
    findFirst: async (a: { where: { link: string } }) =>
      notices.find((n) => n.link === a.where.link) ?? null,
  },
};

const notify = async (p: { link: string; type: string; message: string }) => void notices.push(p);
const run = (send: typeof notify = notify) =>
  askScreenUsageFollowups(NOW, { db: db as never, notify: send });
const done = (over: Partial<Task> = {}): Task => ({
  id: 1,
  title: '一覧の画面',
  status: 'done',
  completedAt: daysAgo(14),
  projectId: null,
  ...over,
});

beforeEach(() => {
  tasks = [done()];
  confirmed = [1];
  logs = [];
  notices = [];
  failRead = false;
  nextId = 1;
});

describe('askScreenUsageFollowups', () => {
  it('scene 3: sends one notice 14 days after a confirmed screen task', async () => {
    await run();
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({ type: 'system', link: '/tasks/1?showHeader=true' });
    expect(notices[0].message).toContain('一覧の画面');
  });

  it('scene 4: does not send again, also after the notices were deleted', async () => {
    await run();
    await run();
    expect(notices).toHaveLength(1);
    notices = [];
    await run();
    expect(notices).toHaveLength(0);
  });

  it.each([
    ['scene 5: no confirmation of the screen result', () => (confirmed = [])],
    ['scene 7: a cancelled task', () => (tasks = [done({ status: 'cancelled' })])],
    ['scene 7: a deleted task', () => (tasks = [])],
    ['a reopened task', () => (tasks = [done({ status: 'in-progress' })])],
    ['a task without a completion time', () => (tasks = [done({ completedAt: null })])],
  ])('%s: nothing is sent', async (_name, arrange) => {
    arrange();
    await run();
    expect(notices).toHaveLength(0);
    expect(logs).toHaveLength(0);
  });

  it('asks at 14 days and not at 13', async () => {
    tasks = [done({ completedAt: daysAgo(13) })];
    await run();
    expect(notices).toHaveLength(0);
    tasks = [done({ completedAt: daysAgo(14, 1) })];
    await run();
    expect(notices).toHaveLength(0);
    tasks = [done({ completedAt: daysAgo(14) })];
    await run();
    expect(notices).toHaveLength(1);
  });

  it('sends one notice for concurrent runs', async () => {
    await Promise.all([run(), run()]);
    expect(notices).toHaveLength(1);
  });

  it('retries later when the send left no notice, and only then', async () => {
    await run(async () => {
      throw new Error('send failed');
    });
    expect(logs).toHaveLength(0);
    await run(async (p) => {
      notices.push(p);
      throw new Error('broadcast failed');
    });
    expect(logs).toHaveLength(1);
    await run();
    expect(notices).toHaveLength(1);
  });

  it('goes on with the next task when one fails, and never throws', async () => {
    tasks = [done(), done({ id: 2, title: '二つ目' })];
    confirmed = [1, 2, 2];
    await run(async (p) => {
      if (p.link.includes('/1?')) throw new Error('send failed');
      notices.push(p);
    });
    expect(notices.map((n) => n.link)).toEqual(['/tasks/2?showHeader=true']);

    failRead = true;
    await expect(run()).resolves.toBeUndefined();
  });
});
