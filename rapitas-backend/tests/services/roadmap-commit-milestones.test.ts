/**
 * roadmap-commit-milestones.test
 *
 * Committing an approved roadmap with milestones (節目): they are created
 * under the goal's project in plan order, after any it already has, with the
 * approved criteria; each task is filed under its milestone. With no project
 * there is nowhere to put a milestone, so none are made.
 */
import { describe, expect, test, beforeEach, mock } from 'bun:test';

let created: { model: string; data: Record<string, unknown> }[] = [];
let nextId = 100;
let lastSortOrder: number | null = null;

mock.module('../../config/database', () => ({
  prisma: {
    theme: {
      create: async ({ data }: { data: Record<string, unknown> }) => {
        created.push({ model: 'theme', data });
        return { id: nextId++ };
      },
    },
    project: {
      create: async ({ data }: { data: Record<string, unknown> }) => {
        created.push({ model: 'project', data });
        return { id: nextId++ };
      },
    },
    milestone: {
      findFirst: async () => (lastSortOrder === null ? null : { sortOrder: lastSortOrder }),
      create: async ({ data }: { data: Record<string, unknown> }) => {
        created.push({ model: 'milestone', data });
        return { id: nextId++ };
      },
    },
  },
  ensureDatabaseConnection: async () => {},
}));

mock.module('../../services/task/task-mutations', () => ({
  createTask: async (_p: unknown, input: Record<string, unknown>) => {
    created.push({ model: 'task', data: input });
    return { id: nextId++ };
  },
}));

const { commitRoadmap } = await import('../../services/assistant/roadmap-commit');

const step = (title: string, milestoneIndex?: number) => ({
  title,
  description: title,
  acceptanceCriteria: [`${title}が終わっている`],
  ...(milestoneIndex !== undefined ? { milestoneIndex } : {}),
});

const PLAN = {
  goal: '基本情報に合格する',
  themeChoice: { kind: 'none' as const },
  projectChoice: { kind: 'existing' as const, id: 7 },
  milestones: [
    { name: '基礎固め', acceptanceCriteria: ['午前の過去問で7割'], dueDate: '2026-12-01' },
    { name: '仕上げ', acceptanceCriteria: ['模試で合格点'] },
  ],
  steps: [step('テキスト', 0), step('過去問', 0), step('模試', 1), step('申し込み')],
};

beforeEach(() => {
  created = [];
  nextId = 100;
  lastSortOrder = null;
});

describe('commitRoadmap — milestones', () => {
  test('creates the milestones under the project with their criteria, then files tasks under them', async () => {
    const result = await commitRoadmap(PLAN);
    const milestones = created.filter((c) => c.model === 'milestone').map((c) => c.data);
    expect(milestones).toEqual([
      {
        projectId: 7,
        name: '基礎固め',
        acceptanceCriteria: JSON.stringify(['午前の過去問で7割']),
        dueDate: new Date('2026-12-01'),
        sortOrder: 0,
      },
      {
        projectId: 7,
        name: '仕上げ',
        acceptanceCriteria: JSON.stringify(['模試で合格点']),
        sortOrder: 1,
      },
    ]);
    const tasks = created.filter((c) => c.model === 'task').map((c) => c.data);
    expect(tasks.map((t) => t.milestoneId)).toEqual([100, 100, 101, undefined]);
    expect(result.milestoneIds).toEqual([100, 101]);
    // Milestones are created before any task, so a task never points at a missing one.
    expect(created.findIndex((c) => c.model === 'task')).toBeGreaterThan(
      created.findLastIndex((c) => c.model === 'milestone'),
    );
  });

  test('appends after the milestones the project already has', async () => {
    lastSortOrder = 4;
    await commitRoadmap(PLAN);
    const orders = created.filter((c) => c.model === 'milestone').map((c) => c.data.sortOrder);
    expect(orders).toEqual([5, 6]);
  });

  test('creates no milestones when a small plan has no project', async () => {
    const result = await commitRoadmap({
      ...PLAN,
      projectChoice: { kind: 'none' },
      steps: [step('a'), step('b')],
    });
    expect(created.some((c) => c.model === 'milestone')).toBe(false);
    expect(created.some((c) => c.model === 'project')).toBe(false);
    expect(
      created.filter((c) => c.model === 'task').every((c) => c.data.milestoneId === undefined),
    ).toBe(true);
    expect(result.milestoneIds).toEqual([]);
    expect(result.projectId).toBeNull();
  });

  test('creates a project for an explicit new choice, unchanged by the rule', async () => {
    const result = await commitRoadmap({
      ...PLAN,
      projectChoice: { kind: 'new', name: '資格取得' },
    });
    const projects = created.filter((c) => c.model === 'project');
    expect(projects).toHaveLength(1);
    expect(projects[0].data.name).toBe('資格取得');
    expect(result.projectId).toBe(100);
    const tasks = created.filter((c) => c.model === 'task').map((c) => c.data);
    expect(tasks.every((t) => t.projectId === 100)).toBe(true);
  });

  test('files steps under milestones when promoted', async () => {
    const result = await commitRoadmap({ ...PLAN, projectChoice: { kind: 'none' } });
    const project = created.find((c) => c.model === 'project');
    expect(project?.data.name).toBe('基本情報に合格する');
    expect(result.projectId).not.toBeNull();
    expect(created.filter((c) => c.model === 'milestone')).toHaveLength(2);
    const tasks = created.filter((c) => c.model === 'task').map((c) => c.data);
    expect(tasks.every((t) => t.projectId === result.projectId)).toBe(true);
    expect(tasks.map((t) => t.milestoneId)).toEqual([101, 101, 102, undefined]);
  });

  test('creates a project without milestones for three steps', async () => {
    const { milestones: _m, ...flat } = PLAN;
    const result = await commitRoadmap({
      ...flat,
      projectChoice: { kind: 'none' },
      steps: [step('a'), step('b'), step('c')],
    });
    expect(result.projectId).not.toBeNull();
    expect(created.some((c) => c.model === 'milestone')).toBe(false);
    expect(created.filter((c) => c.model === 'task')).toHaveLength(3);
  });

  test('cuts the goal name at MAX_TITLE', async () => {
    await commitRoadmap({
      ...PLAN,
      goal: 'あ'.repeat(130),
      projectChoice: { kind: 'none' },
    });
    const project = created.find((c) => c.model === 'project');
    expect((project?.data.name as string).length).toBe(120);
  });

  test('does not create a project from a blank goal', async () => {
    const result = await commitRoadmap({ ...PLAN, goal: '   ', projectChoice: { kind: 'none' } });
    expect(created.some((c) => c.model === 'project')).toBe(false);
    expect(result.projectId).toBeNull();
  });

  test('a plan without milestones commits exactly as before', async () => {
    const { milestones: _m, ...flat } = PLAN;
    const result = await commitRoadmap({ ...flat, steps: [step('a'), step('b')] });
    expect(created.some((c) => c.model === 'milestone')).toBe(false);
    expect(result.taskIds).toHaveLength(2);
  });
});
