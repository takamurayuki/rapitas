/**
 * companion-selection.ci-wait.test
 *
 * Task 1554 R1: the companion (2nd+) selection must not pick a candidate whose
 * plan overlaps the PR of a task waiting for CI — including via the
 * "every candidate overlaps" fallback. Run on its own: mock.module is process-global.
 */
import { describe, test, expect, mock, beforeEach } from 'bun:test';
import type { PrismaClient } from '../../../../../generated/prisma-postgres';
import { fakeThemeAutoRun, runningRow, type FakeRow } from './fake-theme-auto-run.test-support';

mock.module('../../../../../config/logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }),
}));
const events: Array<{ evt: string; fields: Record<string, unknown> }> = [];
mock.module('../../../../observability', () => ({
  logCycleEvent: (evt: string, fields: Record<string, unknown>) => events.push({ evt, fields }),
}));
let ciWaitFiles: string[] = ['rapitas-frontend/src/beta/b.tsx'];
mock.module('../../open-pr-files-cache', () => ({
  PR_FILES_CACHE_TTL_MS: 60_000,
  clearPrFilesCache: () => {},
  getOpenAutoPrsForTheme: async () => [{ prNumber: 1746, linkedTaskId: 1530, files: ciWaitFiles }],
  getOpenAutoPrsForRepository: async () => [
    { prNumber: 1746, linkedTaskId: 1530, files: ciWaitFiles },
  ],
  getPrChangedFiles: async () => ciWaitFiles,
}));
mock.module('../../ci-wait/ci-wait-outcome', () => ({
  CI_WAIT_PHASE: 'awaiting_ci',
  isTaskAwaitingCi: async (_p: unknown, taskId: number) => taskId === 1530,
}));
mock.module('../../../workflow-file-utils', () => ({
  readWorkflowFile: async (id: number) => plans[id] ?? null,
}));
mock.module('../../../workflow-queue', () => ({
  WorkflowQueueService: { getInstance: () => ({ enqueue: async () => ({}) }) },
}));
mock.module('../../../../agents/stop-task-agents', () => ({
  stopTaskTreeAgents: async () => ({ executionIds: [] }),
}));

const { selectCompanionTask } = await import('../companion-selection');
const { parseCompanions } = await import('../companion-json');

interface TaskRow {
  id: number;
  themeId: number;
  status: string;
  description?: string;
}

let rows: FakeRow[];
let tasks: TaskRow[];
let plans: Record<number, string | null>;
let settings: Record<string, unknown>;
let queueCount: number;
let dependencyLinked: boolean;
let importRelated: boolean;
let themes: Array<{ id: number; workingDirectory: string | null }>;
const enqueued: number[] = [];

const plan = (...files: string[]) => files.map((f) => `- \`${f}\``).join('\n');

function prisma(): PrismaClient {
  const fake = fakeThemeAutoRun(rows);
  return {
    userSettings: { findFirst: async () => settings },
    themeAutoRun: fake.model,
    workflowQueueItem: { count: async () => queueCount, findMany: async () => [] },
    theme: {
      findUnique: async (a: { where: { id: number } }) =>
        themes.find((t) => t.id === a.where.id) ?? null,
      findMany: async () => themes,
    },
    taskDependency: { findFirst: async () => (dependencyLinked ? { id: 1 } : null) },
    agentExecution: { findMany: async () => [] },
    task: {
      findUnique: async (a: { where: { id: number } }) => {
        const t = tasks.find((x) => x.id === a.where.id);
        return t ? { id: t.id, description: t.description ?? null } : null;
      },
      count: async () => 0,
      findMany: async (a: { where: Record<string, unknown>; select: Record<string, boolean> }) => {
        // selectNextTask's candidate query is the one selecting `priority`.
        if (a.select.priority) {
          const skip = ((a.where.id as { notIn?: number[] } | undefined)?.notIn ?? []) as number[];
          return tasks
            .filter(
              (t) => t.themeId === a.where.themeId && t.status === 'todo' && !skip.includes(t.id),
            )
            .map((t, i) => ({
              id: t.id,
              status: t.status,
              workflowStatus: null,
              priority: 'medium',
              createdAt: new Date(1_000 + i),
              complexityScore: null,
            }));
        }
        const ids = (a.where.id as { in?: number[] } | undefined)?.in;
        if (ids)
          return tasks
            .filter((t) => ids.includes(t.id))
            .map((t) => ({ id: t.id, status: t.status }));
        return [];
      },
    },
    gitHubPullRequest: { findMany: async () => [] },
  } as unknown as PrismaClient;
}

const deps = () => ({
  readPlan: async (id: number) => plans[id] ?? null,
  importRelated: async () => importRelated,
  enqueue: async (item: { taskId: number }) => {
    enqueued.push(item.taskId);
  },
  now: () => 5_000,
});

beforeEach(() => {
  events.length = 0;
  enqueued.length = 0;
  settings = { autoRunMaxConcurrency: 2, autoRunMaxConcurrencyPerTheme: 2 };
  queueCount = 1;
  dependencyLinked = false;
  importRelated = false;
  themes = [{ id: 1, workingDirectory: 'C:/Projects/rapitas' }];
  rows = [runningRow({ themeId: 1, currentTaskId: 10 })];
  tasks = [
    { id: 10, themeId: 1, status: 'in-progress' },
    { id: 20, themeId: 1, status: 'todo' },
  ];
  plans = {
    10: plan('rapitas-backend/services/alpha/a.ts'),
    20: plan('rapitas-frontend/src/beta/b.tsx'),
  };
});

const select = () => selectCompanionTask(prisma(), 1, 'priority', deps());
describe('R1: companion selection honours CI-waiting PR files', () => {
  test('every candidate overlaps the CI-wait PR (A released, C running) → nothing is selected or enqueued', async () => {
    ciWaitFiles = ['rapitas-frontend/src/beta/b.tsx'];
    const r = await select();
    expect(r.selected).toBeNull();
    expect(enqueued).toEqual([]);
    expect(rows[0]!.companionTasksJson).toBeNull();
  });

  test('a non-overlapping plan is selected', async () => {
    ciWaitFiles = ['rapitas-desktop/src/unrelated.ts'];
    expect(await select()).toEqual({ selected: 20 });
    expect(enqueued).toEqual([20]);
  });

  test('an open PR of a task NOT waiting for CI keeps the legacy fallback', async () => {
    ciWaitFiles = [];
    expect(await select()).toEqual({ selected: 20 });
  });
});

describe('R2: companion add re-checks the per-theme cap after a lost race', () => {
  test('a 3rd member is refused even when the JSON changed under the writer', async () => {
    const { addCompanion } = await import('../theme-active-set');
    tasks.push({ id: 30, themeId: 1, status: 'in-progress' });
    rows[0]!.companionTasksJson = '[{"taskId":30,"since":1}]';
    expect(await addCompanion(prisma(), 1, 20, 5_000, 2)).toBe(false);
    expect(parseCompanions(rows[0]!.companionTasksJson)).toEqual([{ taskId: 30, since: 1 }]);
  });
});
