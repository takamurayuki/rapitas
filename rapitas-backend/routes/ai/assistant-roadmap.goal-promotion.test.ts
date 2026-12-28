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
let themes = new Map<number, { projectId: number | null }>();
let goals = new Set<number>();
let themeUpdates: unknown[] = [];
let failThemeUpdate = false;

type ThemeUpdate = {
  where: { id: number; projectId?: number | null };
  data: { projectId: number };
};

const fakePrisma = {
  category: { findMany: async () => [] },
  theme: {
    findMany: async () => [],
    create: async ({ data }: { data: Record<string, unknown> }) => {
      created.push({ model: 'theme', data });
      const id = nextId++;
      themes.set(id, { projectId: null });
      return { id };
    },
    // Honours `where.projectId`, so a write that drops the condition is caught.
    updateMany: async (args: ThemeUpdate) => {
      themeUpdates.push(args);
      if (failThemeUpdate) throw new Error('db went away');
      const theme = themes.get(args.where.id);
      if (!theme) return { count: 0 };
      if ('projectId' in args.where && theme.projectId !== args.where.projectId) {
        return { count: 0 };
      }
      theme.projectId = args.data.projectId;
      return { count: 1 };
    },
  },
  project: {
    findMany: async () => [],
    findUnique: async ({ where }: { where: { id: number } }) =>
      goals.has(where.id) ? { id: where.id } : null,
    create: async ({ data }: { data: Record<string, unknown> }) => {
      created.push({ model: 'project', data });
      const id = nextId++;
      goals.add(id);
      return { id };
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
  $transaction: async (fn: (tx: unknown) => Promise<unknown>): Promise<unknown> => fn(fakePrisma),
};

mock.module('../../config/database', () => ({
  prisma: fakePrisma,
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
  themes = new Map();
  goals = new Set();
  themeUpdates = [];
  failThemeUpdate = false;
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
  const commit = (
    projectChoice: Record<string, unknown>,
    steps: unknown[],
    themeChoice: Record<string, unknown> = { kind: 'none' },
  ) =>
    post('commit', {
      confirmed: true,
      goal: '2027年3月までに転職する',
      themeChoice,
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

  const existingTheme = (id: number, projectId: number | null) => {
    themes.set(id, { projectId });
    return { kind: 'existing', id };
  };
  const newGoal = { kind: 'new', name: '転職' };
  const createdGoalId = () => [...goals].at(-1) as number;

  test('commit sets the new goal as default of an existing theme without one', async () => {
    const res = await commit(newGoal, four, existingTheme(23, null));
    expect(res.status).toBe(200);
    expect(themes.get(23)?.projectId).toBe(createdGoalId());
  });

  test('commit sets the new goal as default of a new theme', async () => {
    await commit(newGoal, four, { kind: 'new', name: '応用情報' });
    expect(themes.size).toBe(1);
    expect([...themes.values()][0].projectId).toBe(createdGoalId());
  });

  test("commit keeps the theme's existing default goal", async () => {
    goals.add(3);
    await commit(newGoal, four, existingTheme(23, 3));
    expect(themes.get(23)?.projectId).toBe(3);
  });

  test('commit leaves the theme alone for none with two steps', async () => {
    await commit({ kind: 'none' }, four.slice(0, 2), existingTheme(23, null));
    expect(goals.size).toBe(0);
    expect(themeUpdates).toEqual([]);
    expect(themes.get(23)?.projectId).toBeNull();
  });

  test('commit writes no theme default without a theme', async () => {
    const res = await commit(newGoal, four);
    expect(res.status).toBe(200);
    expect(goals.size).toBe(1);
    expect(themeUpdates).toEqual([]);
  });

  test('commit sets a promoted goal as the theme default at three steps', async () => {
    await commit({ kind: 'none' }, four.slice(0, 3), existingTheme(23, null));
    expect(goals.size).toBe(1);
    expect(themes.get(23)?.projectId).toBe(createdGoalId());
  });

  test('commit adopts an existing goal only when the theme has no default', async () => {
    goals = new Set([3, 4]);
    const empty = existingTheme(23, null);
    const taken = existingTheme(24, 4);
    await commit({ kind: 'existing', id: 3 }, four, empty);
    await commit({ kind: 'existing', id: 3 }, four, taken);
    expect(themes.get(23)?.projectId).toBe(3);
    expect(themes.get(24)?.projectId).toBe(4);
  });

  test('commit does not store a missing goal as the theme default', async () => {
    const res = await commit({ kind: 'existing', id: 999 }, four, existingTheme(23, null));
    expect(res.status).toBe(200);
    expect(themes.get(23)?.projectId).toBeNull();
  });

  test('commit still creates the tasks when the theme default write fails', async () => {
    failThemeUpdate = true;
    const res = await commit(newGoal, four, existingTheme(23, null));
    expect(res.status).toBe(200);
    expect(themeUpdates).toHaveLength(1);
    expect(created.filter((c) => c.model === 'task')).toHaveLength(4);
    expect(themes.get(23)?.projectId).toBeNull();
  });
});
