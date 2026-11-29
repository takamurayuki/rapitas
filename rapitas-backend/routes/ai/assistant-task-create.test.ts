/**
 * assistant-task-create tests (task 1604)
 *
 * The confirmed create with the supervisor-grade draft: nothing is filed
 * before the person confirms, and once they do the task is filed with its
 * priority, its prerequisites and the two fixed criteria in the jury's
 * column. Asserted on the calls the route made, not only its response.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { Elysia } from 'elysia';

let created: Record<string, unknown>[] = [];
let audited: Record<string, unknown>[] = [];
let prerequisiteCalls: Array<{ taskId: number; ids: number[] }> = [];
let prerequisiteResult: { ok: true; ids: number[] } | { ok: false; code: string; message: string } =
  { ok: true, ids: [] };

mock.module('../../config/database', () => ({
  prisma: {
    assistantAction: {
      create: async ({ data }: { data: Record<string, unknown> }) => {
        audited.push(data);
        return { id: audited.length };
      },
    },
    taskCompanion: { updateMany: async () => ({ count: 1 }) },
  },
  ensureDatabaseConnection: async () => {},
}));

mock.module('../../services/task/task-mutations', () => ({
  createTask: async (_prisma: unknown, data: Record<string, unknown>) => {
    created.push(data);
    return { id: 321, ...data };
  },
}));

const { createAssistantTaskCreateRoutes } = await import('./assistant-task-create');
const { FIXED_CRITERIA } = await import('../../services/assistant/supervisor-draft');

const app = new Elysia({ prefix: '/assistant' }).use(
  createAssistantTaskCreateRoutes({
    setPrerequisites: async (taskId, ids) => {
      prerequisiteCalls.push({ taskId, ids });
      return prerequisiteResult;
    },
  }),
);

async function create(body: unknown) {
  const res = await app.handle(
    new Request('http://localhost/assistant/task-create', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  );
  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
}

const TASK = {
  title: '差し戻しを減らす',
  themeId: 1,
  priority: 'high',
  dependsOn: [1600, 1588],
  draftKind: 'supervisor',
  acceptanceCriteria: ['差し戻しの理由が種類ごとに数えられることをテストで示す'],
};

beforeEach(() => {
  created = [];
  audited = [];
  prerequisiteCalls = [];
  prerequisiteResult = { ok: true, ids: [1600, 1588] };
});

describe('POST /assistant/task-create with a supervisor-grade draft', () => {
  test('files nothing and registers no dependency before the person confirms', async () => {
    const { status, json } = await create({ confirmed: false, task: TASK });
    expect(status).toBe(400);
    expect(json.error).toBe('confirmation_required');
    expect(created).toEqual([]);
    expect(prerequisiteCalls).toEqual([]);
  });

  test('once confirmed, files the task with its priority and prerequisites', async () => {
    const { status, json } = await create({ confirmed: true, task: TASK });
    expect(status).toBe(200);
    expect(json.id).toBe(321);
    expect(created[0]).toMatchObject({ title: '差し戻しを減らす', priority: 'high' });
    expect(prerequisiteCalls).toEqual([{ taskId: 321, ids: [1600, 1588] }]);
    expect(json.dependencyError).toBeUndefined();
  });

  test('the fixed criteria stay in the jury column even when the card lost them', async () => {
    await create({ confirmed: true, task: TASK });
    const ac = created[0].acceptanceCriteria as string[];
    expect(ac.slice(0, 2)).toEqual([...FIXED_CRITERIA]);
    expect(ac).toContain(TASK.acceptanceCriteria[0]);
    expect(created[0].userAcceptanceChecks as string[]).not.toContain(FIXED_CRITERIA[0]);
  });

  test('a refused dependency keeps the task and says what failed', async () => {
    prerequisiteResult = { ok: false, code: 'cycle', message: '循環になります' };
    const { status, json } = await create({ confirmed: true, task: TASK });
    expect(status).toBe(200);
    expect(json.id).toBe(321);
    expect(json.dependencyError).toBe('循環になります');
    expect(created).toHaveLength(1);
  });

  test('a plain draft without draftKind is filed as before, with no fixed criteria added', async () => {
    const { draftKind: _k, dependsOn: _d, ...plain } = TASK;
    await create({ confirmed: true, task: plain });
    const ac = created[0].acceptanceCriteria as string[];
    expect(ac).not.toContain(FIXED_CRITERIA[0]);
    expect(prerequisiteCalls).toEqual([]);
  });
});
