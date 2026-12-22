// @ts-nocheck — Loosely-typed mock setup; types are not the concern of this test file.
/**
 * task-goal-link-routes.test
 *
 * POST /tasks and PATCH /tasks/:id keep a task's goal (projectId) and
 * milestone in agreement (task 2219).
 */
import { describe, it, expect, mock, beforeEach } from 'bun:test';
import { Elysia } from 'elysia';

/** Milestone id to the goal (projectId) that owns it. */
const MILESTONES = { 11: 1, 22: 2 };

let taskMilestoneGoal: number | null = null;
let lookupFails = false;
const reads = [];
const created = [];
const updated = [];

const prisma = {
  milestone: {
    findUnique: async ({ where }) => {
      reads.push(['milestone', where.id]);
      if (lookupFails) throw new Error('db down');
      return where.id in MILESTONES ? { projectId: MILESTONES[where.id] } : null;
    },
  },
  task: {
    findUnique: async ({ where }) => {
      reads.push(['task', where.id]);
      if (lookupFails) throw new Error('db down');
      return {
        milestone: taskMilestoneGoal === null ? null : { projectId: taskMilestoneGoal },
      };
    },
  },
};
const createTask = mock(async (_db, data) => {
  created.push(data);
  return { id: 7, title: data.title };
});
const updateTask = mock(async (_db, id, data) => {
  updated.push(data);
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

const { errorHandler } = await import('../../middleware/error-handler');
const { taskMutationRoutes } = await import('./core/task-mutation-routes');
const { buildTaskUpdate } = await import('../../services/task/task-update-data');

const app = new Elysia().use(errorHandler).use(taskMutationRoutes);

async function send(method: string, path: string, body: Record<string, unknown>) {
  const res = await app.handle(
    new Request(`http://localhost${path}`, {
      method,
      headers: { 'Content-Type': 'application/json', 'X-Rapitas-Source': 'ui' },
      body: JSON.stringify(body),
    }),
  );
  return { status: res.status, text: await res.text() };
}
const post = (fields: Record<string, unknown>) => send('POST', '/', { title: 't', ...fields });
const patch = (fields: Record<string, unknown>) => send('PATCH', '/7', fields);

/** The columns the real update writer would store for the input the route passed on. */
function storedData() {
  const before = {
    status: 'todo',
    workflowStatus: null,
    updatedAt: new Date(),
    workspaceId: 1,
    description: null,
  };
  return buildTaskUpdate(7, updated[0], before).updateArgs.data;
}

beforeEach(() => {
  taskMilestoneGoal = null;
  lookupFails = false;
  reads.length = 0;
  created.length = 0;
  updated.length = 0;
});

describe('goal and milestone agreement', () => {
  it('POST fills the goal from the milestone', async () => {
    expect((await post({ milestoneId: 11 })).status).toBe(200);
    expect(created[0]).toMatchObject({ milestoneId: 11, projectId: 1 });
  });

  it('PATCH fills the goal from the milestone', async () => {
    expect((await patch({ milestoneId: 22 })).status).toBe(200);
    expect(storedData()).toMatchObject({ milestoneId: 22, projectId: 2 });
  });

  it('POST rejects a milestone of another goal', async () => {
    const res = await post({ projectId: 1, milestoneId: 22 });
    expect(res.status).toBe(400);
    expect(res.text).toContain('MILESTONE_GOAL_MISMATCH');
    for (const id of ['22', '2', '1']) expect(res.text).toContain(id);
    expect(created).toHaveLength(0);
  });

  it('PATCH rejects a milestone of another goal', async () => {
    const res = await patch({ projectId: 1, milestoneId: 22 });
    expect(res.status).toBe(400);
    expect(res.text).toContain('MILESTONE_GOAL_MISMATCH');
    expect(updated).toHaveLength(0);
  });

  it('POST and PATCH keep a matching pair', async () => {
    expect((await post({ projectId: 1, milestoneId: 11 })).status).toBe(200);
    expect((await patch({ projectId: 1, milestoneId: 11 })).status).toBe(200);
    expect(created[0]).toMatchObject({ projectId: 1, milestoneId: 11 });
    expect(storedData()).toMatchObject({ projectId: 1, milestoneId: 11 });
  });

  it('requests without goal fields read nothing', async () => {
    expect((await post({})).status).toBe(200);
    expect((await patch({ title: 'u' })).status).toBe(200);
    expect(reads).toEqual([]);
    expect(created[0]).toEqual({ title: 't' });
    expect(updated[0]).toEqual({ title: 'u' });
  });

  it('rejects a milestone that does not exist', async () => {
    for (const milestoneId of [0, -1, 1.5, 999]) {
      for (const res of [await post({ milestoneId }), await patch({ milestoneId })]) {
        expect(res.status).toBe(400);
        expect(res.text).toContain('MILESTONE_NOT_FOUND');
      }
    }
    expect(created).toHaveLength(0);
    expect(updated).toHaveLength(0);
    // Only a positive integer is looked up.
    expect(reads).toEqual([
      ['milestone', 999],
      ['milestone', 999],
    ]);
  });

  it('PATCH moving the goal drops the old milestone', async () => {
    taskMilestoneGoal = 1;
    expect((await patch({ projectId: 2 })).status).toBe(200);
    expect(storedData()).toMatchObject({ projectId: 2, milestoneId: null });
  });

  it('PATCH keeps the milestone when nothing disagrees', async () => {
    for (const goal of [2, null]) {
      taskMilestoneGoal = goal;
      updated.length = 0;
      expect((await patch({ projectId: 2 })).status).toBe(200);
      expect(storedData()).not.toHaveProperty('milestoneId');
    }
  });

  it('POST does not write when the lookup fails', async () => {
    lookupFails = true;
    expect((await post({ milestoneId: 11 })).status).toBe(500);
    expect(created).toHaveLength(0);
  });

  it('PATCH does not write when the lookup fails', async () => {
    lookupFails = true;
    for (const fields of [{ milestoneId: 11 }, { projectId: 2 }]) {
      expect((await patch(fields)).status).toBe(500);
    }
    expect(updated).toHaveLength(0);
  });
});
