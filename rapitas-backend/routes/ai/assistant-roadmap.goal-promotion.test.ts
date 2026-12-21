/**
 * assistant-roadmap.goal-promotion.test
 *
 * Drives the real draft and commit routes with the real services behind them
 * (only the model, the database and task creation are faked), so a roadmap the
 * model filed under "none" is proven to become a goal at both HTTP entrances.
 */
import { describe, expect, test, beforeEach, mock } from 'bun:test';

let created: { model: string; data: Record<string, unknown> }[] = [];
let nextId = 100;
let reply = '{}';

mock.module('../../config/database', () => ({
  prisma: {
    theme: {
      findMany: async () => [],
      create: async ({ data }: { data: Record<string, unknown> }) => {
        created.push({ model: 'theme', data });
        return { id: nextId++ };
      },
    },
    project: {
      findMany: async () => [],
      create: async ({ data }: { data: Record<string, unknown> }) => {
        created.push({ model: 'project', data });
        return { id: nextId++ };
      },
    },
    milestone: {
      findFirst: async () => null,
      create: async ({ data }: { data: Record<string, unknown> }) => {
        created.push({ model: 'milestone', data });
        return { id: nextId++ };
      },
    },
    userSettings: { findFirst: async () => null },
  },
  ensureDatabaseConnection: async () => {},
}));
mock.module('../../utils/ai-client', () => ({
  sendAIMessage: async () => ({ content: reply, tokensUsed: 0 }),
}));
mock.module('../../services/system/rapi-profile-store', () => ({
  MAX_RAPI_PROFILE_LENGTH: 1200,
  readRapiProfile: async () => null,
  writeRapiProfile: async () => {},
  readRapiCharacter: async () => null,
  writeRapiCharacter: async () => {},
}));
mock.module('../../services/task/task-mutations', () => ({
  createTask: async (_p: unknown, input: Record<string, unknown>) => {
    created.push({ model: 'task', data: input });
    return { id: nextId++ };
  },
}));
mock.module('../../services/assistant/action-log', () => ({
  recordAction: async () => null,
  listRecentActions: async () => [],
}));

const { assistantRoadmapRoutes } = await import('./assistant-roadmap.routes');

const post = (path: string, body: Record<string, unknown>) =>
  assistantRoadmapRoutes.handle(
    new Request(`http://localhost/assistant/roadmap/${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  );

const modelStep = (title: string, milestone: number | null) => ({
  title,
  action: title,
  done: [`${title}が終わっている`],
  milestone,
});
const MODEL_PLAN = {
  goal: '2027年3月までに転職する',
  themeChoice: { kind: 'new', name: '転職', reason: 'なし' },
  projectChoice: { kind: 'none', reason: '目標がまだ具体化されていない' },
  questions: [],
  milestones: [
    { name: '準備', done: ['職務経歴書が完成'], dueInDays: null },
    { name: '応募', done: ['5社に応募'], dueInDays: null },
  ],
  steps: [
    modelStep('経歴の棚卸し', 0),
    modelStep('書類を作る', 0),
    modelStep('応募する', 1),
    modelStep('面接を受ける', 1),
  ],
};

const approvedStep = (title: string, milestoneIndex?: number) => ({
  title,
  description: '',
  acceptanceCriteria: [`${title}が終わっている`],
  ...(milestoneIndex !== undefined ? { milestoneIndex } : {}),
});

beforeEach(() => {
  created = [];
  nextId = 100;
});

describe('POST /assistant/roadmap/draft', () => {
  const draft = async () => {
    const res = await post('draft', {
      text: '転職したい',
      answers: [{ question: 'q', answer: 'a' }],
    });
    return (await res.json()) as {
      draft: { projectChoice: { kind: string; name?: string }; milestones: unknown[] };
    };
  };

  test('draft route returns new and milestones for none with three or more steps', async () => {
    reply = JSON.stringify(MODEL_PLAN);
    const { draft: d } = await draft();
    expect(d.projectChoice.kind).toBe('new');
    expect(d.projectChoice.name).toBe('2027年3月までに転職する');
    expect(d.milestones).toHaveLength(2);
  });

  test('draft route keeps none for two steps', async () => {
    reply = JSON.stringify({ ...MODEL_PLAN, steps: MODEL_PLAN.steps.slice(0, 2) });
    const { draft: d } = await draft();
    expect(d.projectChoice.kind).toBe('none');
    expect(d.milestones).toEqual([]);
  });
});

describe('POST /assistant/roadmap/commit', () => {
  const commit = (projectChoice: Record<string, unknown>, steps: unknown[]) =>
    post('commit', {
      confirmed: true,
      goal: '2027年3月までに転職する',
      themeChoice: { kind: 'none' },
      projectChoice,
      milestones: [
        { name: '準備', acceptanceCriteria: ['職務経歴書が完成'] },
        { name: '応募', acceptanceCriteria: ['5社に応募'] },
      ],
      steps,
    });
  const four = [
    approvedStep('a', 0),
    approvedStep('b', 0),
    approvedStep('c', 1),
    approvedStep('d', 1),
  ];

  test('commit route creates a project and milestones for none with four steps', async () => {
    const res = await commit({ kind: 'none' }, four);
    expect(res.status).toBe(200);
    expect(created.filter((c) => c.model === 'project')).toHaveLength(1);
    expect(created.filter((c) => c.model === 'milestone')).toHaveLength(2);
    const tasks = created.filter((c) => c.model === 'task').map((c) => c.data);
    expect(tasks.every((t) => t.projectId === 100)).toBe(true);
    expect(tasks.map((t) => t.milestoneId)).toEqual([101, 101, 102, 102]);
  });

  test('commit route creates the project for an explicit new choice', async () => {
    await commit({ kind: 'new', name: '転職' }, four);
    const project = created.find((c) => c.model === 'project');
    expect(project?.data.name).toBe('転職');
    const tasks = created.filter((c) => c.model === 'task').map((c) => c.data);
    expect(tasks.every((t) => t.projectId === 100)).toBe(true);
  });

  test('commit route creates no project for none with two steps', async () => {
    await commit({ kind: 'none' }, four.slice(0, 2));
    expect(created.some((c) => c.model === 'project')).toBe(false);
  });
});
