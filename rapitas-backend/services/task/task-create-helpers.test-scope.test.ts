/**
 * task-create-helpers.test-scope.test
 *
 * A task filed with "all the tests pass" is saved with the scoped wording
 * (#1590): a verifier read the original as "run the whole suite" (#1542).
 */
import { describe, expect, it, mock } from 'bun:test';

const noopLogger = {
  info: () => {},
  error: () => {},
  warn: () => {},
  debug: () => {},
  fatal: () => {},
};
mock.module('../../config/logger', () => ({
  createLogger: () => noopLogger,
  logger: noopLogger,
  getBackendLogFilePath: () => '/tmp/backend.log',
}));
mock.module('../../src/services/user-behavior-service', () => ({
  UserBehaviorService: {
    recordTaskCreated: async () => {},
    recordTaskStarted: async () => {},
    recordBehavior: async () => {},
  },
}));
const analyze = mock(async (_input: { acceptanceCriteria?: string[] }) => ({
  complexityScore: 30,
}));
mock.module('../workflow/complexity-analyzer', () => ({
  analyzeTaskComplexityWithLearning: analyze,
}));
mock.module('../workflow/workflow-mode-config', () => ({
  getAllModeSettings: async () => ({}),
  recommendModeFromSettings: () => 'standard',
}));
mock.module('../workflow/learning/workflow-learning-optimizer', () => ({
  applyModeRules: async (_t: unknown, _s: number, baseMode: string) => ({
    mode: baseMode,
    ruleIds: [],
    reasons: [],
  }),
}));
mock.module('./task-mutations', () => ({
  TASK_FULL_INCLUDE: {},
  createTask: async () => null,
  updateTask: async () => null,
}));

const { createParentTask, createSubtask } = await import('./task-create-helpers');

const SCOPED =
  '変更したファイルのテストと、変更したファイルを直接 import しているテストファイルのうち、変更前から落ちていないもの';
const ASKED = [
  '変更前に通っていたテストがすべて通る',
  'すべてのテストが通る',
  '全テストが通る',
  'GET /tasks が 200 を返す',
];
const SAVED = [`${SCOPED}が通る`, `${SCOPED}が通る`, `${SCOPED}が通る`, 'GET /tasks が 200 を返す'];

type CreateArgs = { data: { acceptanceCriteria?: string } };

function fakePrisma() {
  const create = mock(async (_a: CreateArgs) => ({ id: 100 }));
  const task = {
    create,
    findFirst: async () => null,
    findUnique: async () => ({ id: 100, taskLabels: [], workspaceId: null }),
    update: async () => ({}),
  };
  const prisma = {
    task,
    taskLabel: { createMany: async () => ({ count: 0 }) },
    $transaction: async (fn: (tx: unknown) => unknown) => fn({ task }),
  };
  const saved = () => JSON.parse(create.mock.calls[0][0].data.acceptanceCriteria ?? 'null');
  return { prisma: prisma as never, create, saved };
}

describe('creating a task whose criteria ask for the whole suite', () => {
  it('saves the scoped wording for a parent task, and analyses that wording', async () => {
    const { prisma, saved } = fakePrisma();
    await createParentTask(prisma, 'parent', undefined, { acceptanceCriteria: ASKED });
    expect(saved()).toEqual(SAVED);
    expect(analyze.mock.calls[0][0].acceptanceCriteria).toEqual(SAVED);
  });

  it('saves the scoped wording for a subtask', async () => {
    const { prisma, saved } = fakePrisma();
    await createSubtask(prisma, 1, 'child', undefined, { acceptanceCriteria: ASKED });
    expect(saved()).toEqual(SAVED);
  });

  it('writes no criteria column when there are none', async () => {
    const { prisma, create } = fakePrisma();
    await createParentTask(prisma, 'parent', undefined, { acceptanceCriteria: [] });
    expect(create.mock.calls[0][0].data).not.toHaveProperty('acceptanceCriteria');
  });
});
