/**
 * theme-goal-link.routes.test
 *
 * A theme's default goal through the real routes: POST/PATCH /themes store it
 * and POST /tasks copies it onto a new task (task 2225). The database is a
 * stateful fake because a worktree's shared client predates Theme.projectId.
 * POST /tasks runs the real createTask and createParentTask / createSubtask.
 * Only the database under them is faked.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { Elysia } from 'elysia';

type Row = Record<string, unknown>;

/** Goal (project) ids that exist. */
let goals = new Set<number>();
let themes = new Map<number, Row>();
let tasks: Row[] = [];
/** Order of database calls, `tx:` prefixed when made inside a transaction. */
let calls: string[] = [];
/** Database call that must fail, e.g. `theme.findUnique`. */
let failing = '';

function makeDb(prefix: string) {
  const log = (name: string) => {
    if (name === failing) throw new Error('db down');
    calls.push(`${prefix}${name}`);
  };
  return {
    project: {
      findUnique: async ({ where }: { where: { id: number } }) => {
        log('project.findUnique');
        return goals.has(where.id) ? { id: where.id } : null;
      },
    },
    milestone: { findUnique: async () => ({ projectId: 6 }) },
    theme: {
      findUnique: async ({ where }: { where: { id: number } }) => {
        log('theme.findUnique');
        return themes.get(where.id) ?? null;
      },
      create: async ({ data }: { data: Row }) => {
        log('theme.create');
        const row = { id: themes.size + 1, projectId: null, ...data };
        themes.set(row.id as number, row);
        return row;
      },
      update: async ({ where, data }: { where: { id: number }; data: Row }) => {
        log('theme.update');
        const row = { ...themes.get(where.id), ...data };
        themes.set(where.id, row);
        return row;
      },
    },
    task: {
      findFirst: async () => null,
      findUnique: async ({ where }: { where: { id: number } }) =>
        tasks.find((t) => t.id === where.id) ?? null,
      findMany: async () => tasks,
      create: async ({ data }: { data: Row }) => {
        const row = { id: 100 + tasks.length, parentId: null, ...data };
        tasks.push(row);
        return row;
      },
      update: async () => {
        log('task.update');
        return {};
      },
      updateMany: async () => {
        log('task.updateMany');
        return { count: 0 };
      },
    },
    taskLabel: { createMany: async () => ({}) },
    notification: { create: async () => ({}) },
  };
}

const prisma = {
  ...makeDb(''),
  $transaction: async (run: (tx: unknown) => Promise<unknown>) => run(makeDb('tx:')),
};

const silent = () => ({ info: () => {}, error: () => {}, warn: () => {}, debug: () => {} });
mock.module('../../config/database', () => ({
  prisma,
  ensureDatabaseConnection: () => Promise.resolve(),
}));
mock.module('../../config', () => ({
  prisma,
  getProjectRoot: () => '/tmp/rapitas-test',
  createLogger: silent,
  logger: silent(),
}));
mock.module('../../config/logger', () => ({ createLogger: silent, logger: silent() }));
// Skips the follow-up work (behaviour log, complexity analysis) of a new task.
mock.module('../../services/system/api-recovery-mode', () => ({
  isApiRecoveryMode: () => true,
  apiRecoveryRequestGuard: () => undefined,
}));

const { errorHandler } = await import('../../middleware/error-handler');
const { themesRoutes } = await import('./themes');
const { taskMutationRoutes } = await import('../tasks/core/task-mutation-routes');

const themeApp = new Elysia().use(errorHandler).use(themesRoutes);
// Mounted under /tasks as routes/tasks/tasks.ts does.
const taskApp = new Elysia({ prefix: '/tasks' }).use(errorHandler).use(taskMutationRoutes);

async function send(app: typeof themeApp, method: string, path: string, body: Row) {
  const res = await app.handle(
    new Request(`http://localhost${path}`, {
      method,
      headers: { 'Content-Type': 'application/json', 'X-Rapitas-Source': 'ui' },
      body: JSON.stringify(body),
    }),
  );
  return { status: res.status, text: await res.text() };
}
const postTask = (fields: Row) => send(taskApp, 'POST', '/tasks', { title: 't', ...fields });
const postTheme = (fields: Row) =>
  send(themeApp, 'POST', '/themes', { name: 'n', categoryId: 1, ...fields });
const patchTheme = (id: number, fields: Row) => send(themeApp, 'PATCH', `/themes/${id}`, fields);

beforeEach(() => {
  goals = new Set([5, 6, 8]);
  themes = new Map<number, Row>([
    [1, { id: 1, projectId: 5 }],
    [2, { id: 2, projectId: null }],
    [3, { id: 3, projectId: 999 }],
  ]);
  tasks = [];
  calls = [];
  failing = '';
});

describe('task creation takes the theme goal', () => {
  test('scene 1: POST /tasks takes the theme goal', async () => {
    const res = await postTask({ themeId: 1 });
    expect(res.status).toBe(200);
    expect(tasks[0]?.projectId).toBe(5);
    expect(tasks[0]?.milestoneId).toBeUndefined();
  });

  test('scene 2: explicit projectId wins', async () => {
    await postTask({ themeId: 1 });
    await postTask({ themeId: 1, projectId: 8 });
    expect(tasks.map((t) => t.projectId)).toEqual([5, 8]);
  });

  test('scene 3: theme without goal leaves projectId empty', async () => {
    await postTask({ themeId: 1 });
    await postTask({ themeId: 2 });
    expect(tasks[0]?.projectId).toBe(5);
    expect(tasks[1]?.projectId).toBeUndefined();
  });

  test('does not look up a theme when themeId is absent', async () => {
    await postTask({ themeId: 1 });
    expect(calls).toContain('theme.findUnique');
    calls = [];
    await postTask({});
    expect(calls).not.toContain('theme.findUnique');
    expect(tasks[1]?.projectId).toBeUndefined();
  });

  test('skips a theme goal that no longer exists', async () => {
    await postTask({ themeId: 1 });
    const res = await postTask({ themeId: 3 });
    expect(res.status).toBe(200);
    expect(tasks[0]?.projectId).toBe(5);
    expect(tasks[1]?.projectId).toBeUndefined();
  });

  test('keeps the milestone goal when only a milestone is given', async () => {
    await postTask({ themeId: 1 });
    await postTask({ themeId: 1, milestoneId: 22 });
    expect(tasks.map((t) => t.projectId)).toEqual([5, 6]);
  });

  test.each(['theme.findUnique', 'project.findUnique'])(
    'creates no task when %s fails',
    async (name) => {
      failing = name;
      expect((await postTask({ themeId: 1 })).status).toBe(500);
      expect(tasks).toEqual([]);
    },
  );

  test('subtask with a theme takes the theme goal', async () => {
    tasks.push({ id: 7, parentId: null, workspaceId: null });
    const res = await postTask({ themeId: 1, parentId: 7 });
    expect(res.status).toBe(200);
    expect(tasks[1]?.projectId).toBe(5);
  });

  test.each([
    ["keeps the parent's goal over the theme goal", { projectId: 8 }, [8, undefined]],
    ['of a parent with only a milestone gets no theme goal', { milestoneId: 22 }, [undefined, 22]],
  ])('subtask %s', async (_name, parentGoal, expected) => {
    tasks.push({ id: 7, parentId: null, workspaceId: null, ...parentGoal });
    await postTask({ themeId: 1, parentId: 7 });
    expect([tasks[1]?.projectId, tasks[1]?.milestoneId]).toEqual(expected);
  });
});

describe('theme routes store the goal', () => {
  test('POST /themes stores the goal', async () => {
    const res = await postTheme({ projectId: 5 });
    expect(res.status).toBe(200);
    expect(themes.get(4)?.projectId).toBe(5);
  });

  test('scene 5: POST /themes rejects a missing goal', async () => {
    const res = await postTheme({ projectId: 404 });
    expect(res.status).toBe(400);
    expect(calls).not.toContain('tx:theme.create');
    expect(themes.size).toBe(3);
  });

  test('scene 5: PATCH /themes/:id rejects a missing goal', async () => {
    const res = await patchTheme(1, { projectId: 404 });
    expect(res.status).toBe(400);
    expect(themes.get(1)?.projectId).toBe(5);
  });

  test('rejects non-positive or fractional goal ids', async () => {
    goals = new Set([0, -1, 1.5]);
    for (const projectId of [0, -1, 1.5]) {
      expect((await postTheme({ projectId })).status).toBe(400);
      expect((await patchTheme(1, { projectId })).status).toBe(400);
    }
    expect(themes.get(1)?.projectId).toBe(5);
    expect(themes.size).toBe(3);
  });

  test('scene 4: PATCH null unlinks and leaves tasks untouched', async () => {
    await postTask({ themeId: 1 });
    calls = [];
    const res = await patchTheme(1, { projectId: null });
    expect(res.status).toBe(200);
    expect(themes.get(1)?.projectId).toBeNull();
    expect(tasks[0]?.projectId).toBe(5);
    expect(calls.filter((c) => c.includes('task.'))).toEqual([]);
  });

  test('PATCH without projectId keeps the goal', async () => {
    await patchTheme(1, { projectId: 6 });
    await patchTheme(1, { name: 'renamed' });
    expect(themes.get(1)?.projectId).toBe(6);
  });

  test('leaves the theme as it was when the goal cannot be read', async () => {
    failing = 'project.findUnique';
    expect((await patchTheme(1, { projectId: 6 })).status).toBe(500);
    expect((await postTheme({ projectId: 6 })).status).toBe(500);
    expect(themes.get(1)?.projectId).toBe(5);
    expect(themes.size).toBe(3);
  });

  test('unlinking twice succeeds both times', async () => {
    expect((await patchTheme(1, { projectId: null })).status).toBe(200);
    expect((await patchTheme(1, { projectId: null })).status).toBe(200);
    expect(themes.get(1)?.projectId).toBeNull();
  });

  test('checks the goal and writes the theme in one transaction', async () => {
    await postTheme({ projectId: 5 });
    expect(calls).toEqual(['tx:project.findUnique', 'tx:theme.create']);
    calls = [];
    await patchTheme(1, { projectId: 6 });
    expect(calls).toEqual(['theme.findUnique', 'tx:project.findUnique', 'tx:theme.update']);
  });
});
