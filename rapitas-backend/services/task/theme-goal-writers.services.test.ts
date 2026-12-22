/**
 * theme-goal-writers.services.test
 *
 * Every service that files a themed task without POST /tasks must give it the
 * theme's goal (task 2225). Each is driven through its own production entry
 * against a fake database whose theme 1 has goal 5.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';

type Row = Record<string, unknown>;
const THEME = 1;
const GOAL = 5;
const PARENT = 7;
let created: Row[] = [];

const parent: Row = {
  id: PARENT,
  title: '親',
  description: '元の説明',
  themeId: THEME,
  projectId: null,
  acceptanceCriteria: JSON.stringify(['a が通る', 'b が通る']),
};

const prisma = {
  theme: {
    findUnique: async () => ({ id: THEME, projectId: GOAL }),
    findMany: async () => [{ id: THEME, repositoryUrl: 'https://github.com/o/r' }],
  },
  project: { findUnique: async () => ({ id: GOAL }) },
  task: {
    findFirst: async () => null,
    findMany: async () => [],
    count: async () => 20,
    findUnique: async () => parent,
    findUniqueOrThrow: async () => parent,
    create: async ({ data }: { data: Row }) => {
      const row = { id: 100 + created.length, ...data };
      created.push(row);
      return row;
    },
    update: async () => ({}),
  },
  taskLabel: { findMany: async () => [], createMany: async () => ({}) },
  themeAutoRun: { findMany: async () => [{ themeId: THEME }] },
  notification: { findFirst: async () => ({ id: 1 }), create: async () => ({}) },
  workflowFile: { findFirst: async () => null },
  workflowTransition: { findFirst: async () => null, create: async () => ({}) },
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

const ghOutput = (args: string[]) =>
  args[0] === 'repo'
    ? 'https://github.com/o/r\n'
    : JSON.stringify([
        {
          number: 9,
          title: '題名',
          body: '本文',
          labels: [{ name: 'rapitas:task' }],
          updatedAt: new Date().toISOString(),
        },
      ]);
const realChildProcess = { ...(await import('node:child_process')) };
mock.module('node:child_process', () => ({
  ...realChildProcess,
  execFile: (
    _cmd: string,
    args: string[],
    _opts: unknown,
    done: (err: null, result: { stdout: string }) => void,
  ) => done(null, { stdout: ghOutput(args) }),
}));
mock.module('../../utils/ai-client', () => ({
  getApiKeyForProvider: async () => 'k',
  getAuxAiMode: () => 'cli',
  callClaudeCli: async () => ({
    content: JSON.stringify([{ title: '自動', description: 'd', themeId: THEME }]),
    tokensUsed: 0,
  }),
}));
mock.module('../memory/idea-box-service', () => ({
  getUnusedIdeasForContext: async () => [],
  markIdeaAsUsed: async () => {},
}));
mock.module('../task/task-dependencies', () => ({
  setPrerequisites: async () => ({ ok: true }),
  setPrerequisitesInTransaction: async () => ({ ok: true }),
}));
mock.module('../task/task-criteria-write', () => ({
  writeTaskCriteria: async () => ({ ok: true }),
}));

const { executeTaskTool } = await import('../mcp/task-tool-handlers');
const { syncIssuesToTasks } = await import('../github-issues/issue-task-sync');
const { autoGenerateTasks } = await import('../ai/auto-task-generator');
const { generateNextTaskInstance } = await import('../scheduling/recurring-task-service');
const { writeSplitInTransaction } =
  await import('../workflow/task-fit/auto-split/task-fit-split-writes');

beforeEach(() => {
  created = [];
});

const master = (extra: Row) =>
  ({
    id: 3,
    title: '繰り返し',
    description: null,
    isRecurring: true,
    recurrenceRule: 'FREQ=DAILY',
    recurrenceCount: 0,
    themeId: THEME,
    projectId: null,
    milestoneId: null,
    ...extra,
  }) as never;

describe('themed tasks filed by services', () => {
  test('MCP create_task takes the theme goal', async () => {
    await executeTaskTool('rapitas_create_task', { title: 'm', themeId: String(THEME) });
    expect(created.map((t) => t.projectId)).toEqual([GOAL]);
  });

  test('issue sync takes the theme goal', async () => {
    const result = await syncIssuesToTasks();
    expect(result.created).toEqual([9]);
    expect(created.map((t) => t.projectId)).toEqual([GOAL]);
  });

  test('auto generation takes the theme goal', async () => {
    await autoGenerateTasks({ force: true });
    expect(created.map((t) => t.projectId)).toEqual([GOAL]);
  });

  test('recurrence fills a missing goal from the theme', async () => {
    await generateNextTaskInstance(prisma as never, master({}));
    await generateNextTaskInstance(prisma as never, master({ projectId: 8 }));
    await generateNextTaskInstance(prisma as never, master({ milestoneId: 4 }));
    expect(created.map((t) => t.projectId)).toEqual([GOAL, 8, null]);
  });

  test('auto-split follow-up takes the theme goal', async () => {
    const part = (id: string) => ({
      title: `${id}の目的`,
      scope: `${id}の範囲`,
      files: [`rapitas-backend/services/${id}/x.ts`],
      purposeIds: [id],
      acceptanceCriteria: [`${id} が通る`],
      dependsOn: [],
    });
    await writeSplitInTransaction(prisma as never, PARENT, [part('a'), part('b')], {});
    expect(created.map((t) => t.projectId)).toEqual([GOAL]);
  });
});
