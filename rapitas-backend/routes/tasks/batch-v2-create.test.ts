// @ts-nocheck — Loosely-typed mock setup; types are not the concern of this test file.
/**
 * batch-v2-create.test
 *
 * `POST /tasks` inside a batch (/batch/v2) follows the same rules as the plain
 * POST /tasks (task 2230). The real createTask runs against an in-memory fake
 * database, so goal, milestone and parent inheritance are not stubbed.
 */
import { beforeEach, describe, expect, it, mock } from 'bun:test';
import { Elysia } from 'elysia';

/** Milestone id to the goal (projectId) that owns it. */
const MILESTONES = { 11: 1, 22: 2 };
const PARENT = { id: 50, workspaceId: 1, projectId: 2, milestoneId: 22 };

let written = [];
let logs = [];
let lookupFails = false;
const cleared = [];
const splitWarnings = [];

const task = {
  findUnique: async ({ where }) => {
    if (where.id === PARENT.id) return PARENT;
    if (where.id === 2099) return { id: 2099, workspaceId: 1 };
    return written.find((row) => row.id === where.id) ?? null;
  },
  findFirst: async () => null,
  create: async ({ data }) => {
    const row = { id: 100 + written.length, ...data };
    written.push(row);
    return row;
  },
};
const prisma = {
  task,
  milestone: {
    findUnique: async ({ where }) => {
      if (lookupFails) throw new Error('db down');
      return where.id in MILESTONES ? { projectId: MILESTONES[where.id] } : null;
    },
  },
  project: { findUnique: async ({ where }) => ({ id: where.id }) },
  theme: { findUnique: async () => null },
  activityLog: {
    findMany: async () => [],
    create: async ({ data }) => (logs.push(data), data),
  },
  notification: { create: async () => ({}) },
  $transaction: async (run) => run(prisma),
};

const silent = () => ({ info: () => {}, error: () => {}, warn: () => {}, debug: () => {} });
mock.module('../../config/database', () => ({
  prisma,
  ensureDatabaseConnection: () => Promise.resolve(),
}));
mock.module('../../config', () => ({
  prisma,
  getProjectRoot: () => process.cwd(),
  createLogger: silent,
  logger: silent(),
}));
mock.module('../../config/logger', () => ({ createLogger: silent, logger: silent() }));
mock.module('../../services/core/cache-service', () => ({
  CacheService: class {},
  cacheService: {
    get: async () => null,
    set: async () => {},
    delete: async () => {},
    clear: async (prefix) => void cleared.push(prefix),
    getStats: () => ({}),
  },
  CacheKeys: { task: (id) => `task:${id}`, TTL: {} },
  Cacheable: () => (_target, _key, descriptor) => descriptor,
}));
mock.module('../../src/services/user-behavior-service', () => ({
  UserBehaviorService: { recordTaskCreated: async () => {} },
}));
mock.module('../../services/task/task-create-workflow-mode', () => ({
  assignInitialWorkflowMode: async () => {},
}));
mock.module('../../services/task/task-parent-status-sync', () => ({
  syncParentStatusFromSubtasks: async () => {},
}));
mock.module('../../services/communication/realtime-service', () => ({
  RealtimeService: class {},
  realtimeService: { sendTaskUpdate: () => {}, broadcast: () => {} },
}));
mock.module('../../services/search/search-miss-service', () => ({
  linkTaskToMiss: async () => {},
  autoLinkMatchingMisses: async () => {},
  resolveSearchMissForTask: async () => {},
  recordSearchMiss: async () => {},
  getTopMissedQueries: async () => [],
  getRelatedMisses: async () => [],
  getMissAnalytics: async () => ({}),
}));
mock.module('../../services/workflow/subtask-split-guard', () => ({
  warnIfSubtaskCreatedDuringDisabledSplit: async (created) =>
    void splitWarnings.push(created.parentId),
}));

const { batchRoutesV2 } = await import('./batch-v2');
const { taskMutationRoutes } = await import('./core/task-mutation-routes');
const app = new Elysia().use(batchRoutesV2);

/** Send one `POST /tasks` element per entry and return the per-element results. */
async function batchCreate(...items) {
  const res = await app.handle(
    new Request('http://localhost/batch/v2', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        requests: items.map((params, i) => ({
          id: `r${i}`,
          method: 'POST',
          path: '/tasks',
          params,
        })),
      }),
    }),
  );
  expect(res.status).toBe(200);
  return (await res.json()).results;
}

beforeEach(() => {
  written = [];
  logs = [];
  lookupFails = false;
  cleared.length = 0;
  splitWarnings.length = 0;
});

describe('batch POST /tasks follows the POST /tasks rules', () => {
  it('scenario 1 fills the goal from the milestone', async () => {
    const [result] = await batchCreate({ title: 'a', milestoneId: 11 });
    expect(result.status).toBe(200);
    expect(written).toHaveLength(1);
    expect(written[0]).toMatchObject({ milestoneId: 11, projectId: 1 });
    expect(cleared).toEqual(['tasks:', 'stats:']);
  });

  it('scenario 2 fails only the mismatched item', async () => {
    const results = await batchCreate(
      { title: 'ok', projectId: 1, milestoneId: 11 },
      { title: 'ng', projectId: 1, milestoneId: 22 },
      { title: 'also ok' },
    );
    expect(results.map((r) => r.status)).toEqual([200, 400, 200]);
    expect(results[1].error).toContain('ゴール(ID: 1)と一致しません');
    expect(written.map((row) => row.title).sort()).toEqual(['also ok', 'ok']);
  });

  it('scenario 3 inherits the goal and milestone of the parent', async () => {
    const [result] = await batchCreate({ title: 'child', parentId: PARENT.id });
    expect(result.status).toBe(200);
    expect(written[0]).toMatchObject({ parentId: PARENT.id, projectId: 2, milestoneId: 22 });
    expect(splitWarnings).toEqual([PARENT.id]);
  });

  it('scenario 4 drops columns outside the schema', async () => {
    const [result] = await batchCreate({
      title: 'a',
      id: 9999,
      createdAt: '2000-01-01T00:00:00.000Z',
    });
    expect(result.status).toBe(200);
    expect(written[0].id).toBe(100);
    expect(written[0]).not.toHaveProperty('createdAt');
  });

  it('batch create records the origin and leaves the inspection out', async () => {
    const [result] = await batchCreate({ title: 'a', originTaskId: 2099 });
    expect(result.status).toBe(200);
    expect(logs).toMatchObject([{ taskId: 2099, action: 'task_filed' }]);
    expect(written[0]).not.toHaveProperty('originTaskId');
    for (const key of ['filingIssues', 'filingGaps', 'filingNotes']) {
      expect(result.body).not.toHaveProperty(key);
    }
  });

  it('batch create rejects a missing or empty title', async () => {
    const results = await batchCreate(undefined, null, {}, { title: '' });
    expect(results.map((r) => r.status)).toEqual([400, 400, 400, 400]);
    expect(written).toEqual([]);
    expect(cleared).toEqual([]);
  });

  it('batch create rejects a wrongly typed field', async () => {
    const results = await batchCreate({ title: 'a', projectId: [1] }, { title: 'b' });
    expect(results.map((r) => r.status)).toEqual([400, 200]);
    expect(written.map((row) => row.title)).toEqual(['b']);
  });

  it('batch create rejects an unknown milestone', async () => {
    const results = await batchCreate(
      { title: 'a', milestoneId: 0 },
      { title: 'b', milestoneId: 999 },
    );
    expect(results.map((r) => r.status)).toEqual([400, 400]);
    expect(written).toEqual([]);
  });

  it('batch create maps lookup failures and a missing parent', async () => {
    const [orphan] = await batchCreate({ title: 'a', parentId: 999 });
    expect(orphan.status).toBe(400);
    expect(orphan.error).toContain('親タスク(ID: 999)');
    lookupFails = true;
    const [broken] = await batchCreate({ title: 'b', milestoneId: 11 });
    expect(broken.status).toBe(500);
    expect(written).toEqual([]);
    expect(cleared).toEqual([]);
  });
});

describe('POST /tasks through taskMutationRoutes', () => {
  it('POST fills the goal from the milestone', async () => {
    const res = await taskMutationRoutes.handle(
      new Request('http://localhost/', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'a', milestoneId: 11 }),
      }),
    );
    expect(res.status).toBe(200);
    expect(written[0]).toMatchObject({ milestoneId: 11, projectId: 1 });
  });
});
