/**
 * page-views.routes.test
 *
 * Recording and reading screen open counts through HTTP. The store is injected
 * (no `mock.module`), and the fake applies the query's filters so that a
 * missing condition in the router makes these tests fail.
 */
import { beforeEach, describe, expect, test } from 'bun:test';
import { Elysia } from 'elysia';
import { createPageViewRoutes, type PageViewStore } from './page-views.routes';

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = new Date('2026-12-24T12:00:00.000Z');

interface Row {
  actionType: string;
  metadata: string | null;
  createdAt: Date;
}

let rows: Row[] = [];
let created: Record<string, unknown>[] = [];
let failReads = false;

const store: PageViewStore = {
  create: async ({ data }) => {
    created.push({ ...data });
    rows.push({ ...data, createdAt: NOW });
  },
  findMany: async ({ where }) => {
    if (failReads) throw new Error('database is locked');
    return rows.filter(
      (row) => row.actionType === where.actionType && row.createdAt >= where.createdAt.gte,
    );
  },
};

const app = new Elysia().use(createPageViewRoutes({ store, now: () => NOW }));

const post = (body: unknown) =>
  app.handle(
    new Request('http://localhost/behavior/page-view', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
  );

const get = (query = '') => app.handle(new Request(`http://localhost/behavior/page-views${query}`));

const seed = (path: string, ageMs = 0, actionType = 'page_viewed') =>
  rows.push({
    actionType,
    metadata: JSON.stringify({ path }),
    createdAt: new Date(NOW.getTime() - ageMs),
  });

beforeEach(() => {
  rows = [];
  created = [];
  failReads = false;
});

describe('page view routes', () => {
  test('returns an empty list when nothing is recorded', async () => {
    const res = await get();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual([]);
  });

  test('counts what was posted', async () => {
    await post({ path: '/kanban' });
    await post({ path: '/gantt' });
    await post({ path: '/kanban' });
    expect(await (await get('?days=30')).json()).toEqual([
      { path: '/kanban', count: 2 },
      { path: '/gantt', count: 1 },
    ]);
  });

  test('rejects an invalid path', async () => {
    for (const body of [
      {},
      { path: '' },
      { path: 'kanban' },
      { path: 5 },
      { path: '?a=1' },
      null,
    ]) {
      expect((await post(body)).status).toBe(400);
    }
    expect(created).toEqual([]);
  });

  test('limits path length', async () => {
    expect((await post({ path: `/${'a'.repeat(199)}` })).status).toBe(200);
    expect((await post({ path: `/${'a'.repeat(200)}` })).status).toBe(400);
    expect(created).toHaveLength(1);
  });

  test('stores only the path without context', async () => {
    await post({ path: '/tasks/[id]?showHeader=true' });
    await post({ path: '/kanban#column' });
    expect(created).toEqual([
      { actionType: 'page_viewed', metadata: JSON.stringify({ path: '/tasks/[id]' }) },
      { actionType: 'page_viewed', metadata: JSON.stringify({ path: '/kanban' }) },
    ]);
  });

  test('accepts the day bounds and defaults to 30', async () => {
    seed('/today', 0);
    seed('/month', 29 * DAY_MS);
    seed('/quarter', 90 * DAY_MS);
    const paths = async (query: string) => {
      const res = await get(query);
      expect(res.status).toBe(200);
      return ((await res.json()) as { path: string }[]).map((r) => r.path);
    };
    expect(await paths('?days=1')).toEqual(['/today']);
    expect(await paths('?days=90')).toEqual(['/month', '/quarter', '/today']);
    expect(await paths('')).toEqual(['/month', '/today']);
  });

  test('rejects out-of-range days', async () => {
    for (const days of ['0', '91', '5e2', 'abc', '', '-1', '1.5', '0x10']) {
      expect((await get(`?days=${days}`)).status).toBe(400);
    }
  });

  test('counts only records inside the window', async () => {
    seed('/edge', 30 * DAY_MS);
    seed('/old', 31 * DAY_MS);
    seed('/other', 0, 'task_created');
    expect(await (await get('?days=30')).json()).toEqual([{ path: '/edge', count: 1 }]);
  });

  test('skips unreadable metadata', async () => {
    for (const metadata of [null, 'not json', 'null', '{}', '{"path":3}']) {
      rows.push({ actionType: 'page_viewed', metadata, createdAt: NOW });
    }
    seed('/kanban');
    expect(await (await get()).json()).toEqual([{ path: '/kanban', count: 1 }]);
  });

  test('orders by count then path', async () => {
    for (const path of ['/c', '/b', '/a', '/c']) seed(path);
    expect(await (await get()).json()).toEqual([
      { path: '/c', count: 2 },
      { path: '/a', count: 1 },
      { path: '/b', count: 1 },
    ]);
  });

  test('does not report a failed read as an empty result', async () => {
    failReads = true;
    expect((await get()).status).toBe(500);
  });

  test('is mounted on systemDomainRoutes', async () => {
    // NOTE: the whole barrel resolves the encryption key while loading. In CI that
    // throws (the keyring is skipped once descriptors reach 1024), so a dummy key
    // is supplied, and the barrel is imported here rather than at the top.
    const previousKey = process.env.ENCRYPTION_KEY;
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    try {
      const { systemDomainRoutes } = await import('./index');
      // days is validated before the database is read, so no database is needed.
      const res = await systemDomainRoutes.handle(
        new Request('http://localhost/behavior/page-views?days=0'),
      );
      expect(res.status).toBe(400);
    } finally {
      if (previousKey === undefined) delete process.env.ENCRYPTION_KEY;
      else process.env.ENCRYPTION_KEY = previousKey;
    }
  }, 30_000);
});
