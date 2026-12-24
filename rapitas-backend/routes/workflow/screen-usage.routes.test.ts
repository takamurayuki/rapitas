/**
 * screen-usage.routes.test
 *
 * The follow-up API through app.handle (#2285): the one answer, when a redo is proposed,
 * nothing filed before the person approves and one task however often they do. An
 * in-memory database; the publication step after filing is replaced, so no real DB.
 */
import { describe, it, expect, beforeEach } from 'bun:test';
import { Elysia } from 'elysia';
import { errorHandler } from '../../middleware/error-handler';
import { createScreenUsageRoutes } from './screen-usage.routes';

interface Log {
  id: number;
  taskId: number;
  projectId: number | null;
  action: string;
  metadata?: string;
}
let logs: Log[] = [];
let filed: Record<string, unknown>[] = [];
let failCreate = false;
let nextId = 1;
let published: number[] = [];

const activityLog = {
  findMany: async (a: { where: { taskId: number; action: { in: string[] } } }) =>
    logs.filter((l) => l.taskId === a.where.taskId && a.where.action.in.includes(l.action)),
  create: async (a: { data: Omit<Log, 'id'> }) => {
    const row = { id: nextId++, ...a.data };
    logs.push(row);
    return row;
  },
};
const db = {
  activityLog,
  task: {
    findUnique: async (a: { where: { id: number } }) =>
      a.where.id === 7 ? { id: 7, title: '一覧の画面', themeId: 3, projectId: 4 } : null,
    findFirst: async () => null,
    create: async (a: { data: Record<string, unknown> }) => {
      if (failCreate) throw new Error('insert failed');
      filed.push(a.data);
      return { id: 100 + filed.length, ...a.data };
    },
  },
  theme: { findUnique: async () => null },
  project: { findUnique: async () => null },
  $transaction: async <T>(work: (tx: unknown) => Promise<T>): Promise<T> => {
    const before = { logs: [...logs], filed: [...filed] };
    try {
      return await work(db);
    } catch (err) {
      ({ logs, filed } = before);
      throw err;
    }
  },
};

const app = new Elysia().use(errorHandler).use(
  createScreenUsageRoutes({
    db: db as never,
    finish: async (_db, id) => void published.push(id),
  }),
);

const BASE = 'http://localhost/workflow/tasks/7/screen-usage';
const get = async () => (await app.handle(new Request(BASE))).json();
const post = async (path: string, body?: unknown, source: string | null = 'ui') => {
  const res = await app.handle(
    new Request(`${BASE}/${path}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(source ? { 'X-Rapitas-Source': source } : {}),
      },
      body: JSON.stringify(body ?? {}),
    }),
  );
  return { status: res.status, body: await res.json() };
};
const answer = (choice: string, reason = '') => post('answer', { choice, reason });

beforeEach(() => {
  logs = [{ id: 0, taskId: 7, projectId: 4, action: 'screen_usage_asked' }];
  filed = [];
  published = [];
  failCreate = false;
  nextId = 1;
});

describe('screen usage follow-up API', () => {
  it('shows nothing for a task that was never asked', async () => {
    logs = [];
    expect((await get()).state).toBe('none');
    expect((await answer('useful')).status).toBe(409);
    expect((await post('approve')).status).toBe(409);
  });

  it('records the one answer and refuses a second', async () => {
    expect((await get()).state).toBe('asked');
    const first = await answer('inconvenient', '絞り込みが無い');
    expect(first.status).toBe(200);
    expect(first.body.state).toBe('proposal');
    expect((await answer('useful')).status).toBe(409);
    expect((await get()).answer).toEqual({ choice: 'inconvenient', reason: '絞り込みが無い' });
  });

  it.each([
    ['useful', 'とても良い', 'closed'],
    ['inconvenient', '遅い', 'proposal'],
    ['unused', '場所が分からない', 'proposal'],
    ['inconvenient', '', 'closed'],
    ['unused', '　 \n', 'closed'],
  ])('%s with reason %p is %s', async (choice, reason, state) => {
    expect((await answer(choice, reason)).body.state).toBe(state);
    expect(filed).toHaveLength(0);
    if (state === 'closed') expect((await post('approve')).status).toBe(409);
  });

  it('refuses an unknown answer and too long a reason', async () => {
    expect((await answer('maybe')).status).toBe(400);
    expect((await post('answer', { choice: 'unused', reason: 3 })).status).toBe(400);
    expect((await answer('unused', 'a'.repeat(2001))).status).toBe(400);
    expect((await answer('unused', 'a'.repeat(2000))).status).toBe(200);
  });

  it.each([null, 'operator', 'constructor'])('refuses every write from %p', async (source) => {
    for (const path of ['answer', 'approve', 'dismiss']) {
      expect((await post(path, { choice: 'unused', reason: 'x' }, source)).status).toBe(403);
    }
    expect(logs).toHaveLength(1);
  });

  it('files nothing before approval and exactly one task after it', async () => {
    await answer('unused', '入口が無い');
    expect(filed).toHaveLength(0);
    expect((await post('approve')).body).toEqual({ taskId: 101 });
    expect((await post('approve')).body).toEqual({ taskId: 101 });
    expect(filed).toHaveLength(1);
    expect(published).toEqual([101]);
    expect(filed[0]).toMatchObject({
      title: '作り直し: 一覧の画面',
      themeId: 3,
      projectId: 4,
      status: 'todo',
    });
    expect(String(filed[0].description)).toContain('入口が無い');
    expect((await get()).state).toBe('closed');
  });

  it('files one task for concurrent approvals', async () => {
    await answer('unused', 'x');
    const results = await Promise.all([post('approve'), post('approve')]);
    expect(results.map((r) => r.body.taskId)).toEqual([101, 101]);
    expect(filed).toHaveLength(1);
  });

  it('records one of two concurrent answers', async () => {
    const results = await Promise.all([answer('useful'), answer('unused', 'x')]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
  });

  it('keeps the proposal when filing fails', async () => {
    await answer('inconvenient', 'x');
    failCreate = true;
    expect((await post('approve')).status).toBe(500);
    expect((await get()).state).toBe('proposal');
    failCreate = false;
    expect((await post('approve')).status).toBe(200);
    expect(filed).toHaveLength(1);
  });

  it('dismisses without filing, also against a concurrent approval', async () => {
    await answer('inconvenient', 'x');
    const [dismissed, approved] = await Promise.all([post('dismiss'), post('approve')]);
    expect(dismissed.body.state).toBe('closed');
    expect(approved.status).toBe(409);
    expect((await post('dismiss')).status).toBe(409);
    expect(filed).toHaveLength(0);
  });

  it('rejects an invalid task id', async () => {
    const res = await app.handle(new Request('http://localhost/workflow/tasks/abc/screen-usage'));
    expect(res.status).toBe(400);
  });

  it('is registered in the workflow route barrel', async () => {
    const barrel = await Bun.file(new URL('./index.ts', import.meta.url)).text();
    expect(barrel).toContain('.use(screenUsageRoute)');
  });
});
