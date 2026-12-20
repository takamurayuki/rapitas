// @ts-nocheck — Loosely-typed mock setup; types are not the concern of this test file.
/**
 * task-create-origin.test
 *
 * POST /tasks and PATCH /tasks/:id record which task filed a task
 * (originTaskId, task 2120), once per pair and only for an existing origin.
 */
import { describe, it, expect, mock, beforeEach } from 'bun:test';

let logs = [];
let createFails = false;
let readDelayMs = 0;
const inputs = [];
const lookups = [];
let createAttempts = 0;

const prisma = {
  task: {
    findUnique: async ({ where }) => {
      lookups.push(where.id);
      return where.id === 2099 || where.id === 7 ? { id: where.id, workspaceId: 1 } : null;
    },
  },
  activityLog: {
    findMany: async ({ where }) => {
      const found = logs.filter((l) => l.taskId === where.taskId && l.action === where.action);
      if (readDelayMs) await new Promise((r) => setTimeout(r, readDelayMs));
      return found;
    },
    create: async ({ data }) => {
      createAttempts += 1;
      if (createFails) throw new Error('db down');
      logs.push(data);
      return data;
    },
  },
};
const createTask = mock(async (_db, data) => {
  inputs.push(data);
  return { id: 7, title: data.title };
});
const updateTask = mock(async (_db, id, data) => {
  inputs.push(data);
  return { id };
});

const silent = () => ({ info: () => {}, error: () => {}, warn: () => {}, debug: () => {} });
mock.module('../../config/database', () => ({ prisma }));
mock.module('../../config', () => ({
  prisma,
  getProjectRoot: () => '/tmp/rapitas-test',
  createLogger: silent,
}));
mock.module('../../config/logger', () => ({ createLogger: silent }));
mock.module('../../services/task/task-service', () => ({
  createTask,
  updateTask,
  cleanupDuplicateSubtasks: mock(async () => ({})),
  cleanupAllDuplicateSubtasks: mock(async () => ({})),
  attachBlockedCauses: mock(async (x) => x),
  attachAutoRunCardStatus: mock(async (x) => x),
}));
mock.module('../../services/workflow/subtask-split-guard', () => ({
  warnIfSubtaskCreatedDuringDisabledSplit: mock(async () => {}),
}));

const { taskMutationRoutes } = await import('./core/task-mutation-routes');

async function send(method: string, path: string, body: Record<string, unknown>) {
  const res = await taskMutationRoutes.handle(
    new Request(`http://localhost${path}`, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  );
  return res.status;
}
const post = (originTaskId?: number) => send('POST', '/', { title: 't', originTaskId });
const patch = (originTaskId: number) => send('PATCH', '/7', { originTaskId });

beforeEach(() => {
  logs = [];
  createFails = false;
  readDelayMs = 0;
  inputs.length = 0;
  lookups.length = 0;
  createAttempts = 0;
});

describe('originTaskId', () => {
  it('POST records an existing origin', async () => {
    expect(await post(2099)).toBe(200);
    expect(logs).toEqual([
      { taskId: 2099, workspaceId: 1, action: 'task_filed', metadata: '{"filedTaskId":7}' },
    ]);
    expect(inputs[0]).not.toHaveProperty('originTaskId');
  });

  it('POST ignores a missing origin', async () => {
    for (const origin of [9999, 0, -1, 1.5, 7, undefined]) {
      expect(await post(origin)).toBe(200);
    }
    expect(logs).toEqual([]);
    // Only a positive integer other than the filed task itself is looked up.
    expect(lookups).toEqual([9999]);
  });

  it('PATCH records an existing origin once', async () => {
    expect(await patch(2099)).toBe(200);
    expect(await patch(2099)).toBe(200);
    expect(logs).toHaveLength(1);
    expect(inputs[0]).not.toHaveProperty('originTaskId');
  });

  it('PATCH ignores a missing origin', async () => {
    expect(await patch(9999)).toBe(200);
    expect(logs).toEqual([]);
  });

  it('concurrent sends leave one record', async () => {
    readDelayMs = 20;
    await Promise.all([patch(2099), patch(2099)]);
    expect(logs).toHaveLength(1);
  });

  it('record failure does not fail the request', async () => {
    createFails = true;
    expect(await post(2099)).toBe(200);
    expect(await patch(2099)).toBe(200);
    expect(createAttempts).toBe(2);
    expect(logs).toEqual([]);
  });
});
