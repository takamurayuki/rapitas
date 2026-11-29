/** CI 待ち PR と同伴候補を、選定から枠予約・投入まで照合する。 */
import { beforeEach, expect, mock, test } from 'bun:test';
import type { PrismaClient } from '../../../../../generated/prisma-postgres';
import { fakeThemeAutoRun, runningRow } from './fake-theme-auto-run.test-support';

const themeId = 1;
const waiting = 1530;
const running = 1531;
const candidate = 1532;
const changedFile = 'rapitas-frontend/src/beta/b.tsx';
const repo = 'C:/Projects/test-ci-overlap';
const waitingSince = new Date(1_000);
const waitingPr = { prNumber: 1746, linkedTaskId: waiting, createdAt: waitingSince };
const theme = { id: themeId, workingDirectory: repo };
let prFiles: string[] | null;
let openPrPresent: boolean;
let planReadFails: boolean;
let candidateStatus: string;
let waitStatus: string;
let plans: Record<number, string>;

const openPrs = async () => (openPrPresent ? [waitingPr] : []);
const readPlan = async (id: number) => {
  if (id === candidate && planReadFails) throw new Error('計画の読み取りに失敗');
  return plans[id] ?? null;
};
const enqueue = mock(async (_item: { taskId: number }) => {});
const listAwaitingCi = async () =>
  waitStatus === 'in-progress' ? [{ taskId: waiting, since: waitingSince.toISOString() }] : [];

mock.module('../../../../observability', () => ({ logCycleEvent: () => {} }));
mock.module('../../open-pr-files-cache', () => ({
  getOpenAutoPrsForRepository: openPrs,
  getPrChangedFiles: async () => prFiles ?? [],
  getCurrentCiWaitPrFiles: async () => prFiles,
}));
mock.module('../../../awaiting-ci-lookup', () => ({
  listAwaitingCi,
  readTaskAwaitingCi: async (taskId: number) => taskId === waiting && waitStatus === 'in-progress',
}));
mock.module('../../../workflow-file-utils', () => ({ readWorkflowFile: readPlan }));

const { selectCompanionTask } = await import('../companion-selection');

function setup() {
  const row = runningRow({ themeId, currentTaskId: running });
  const { model, writes } = fakeThemeAutoRun([row]);
  const task = {
    id: candidate,
    status: candidateStatus,
    workflowStatus: 'plan_approved',
    priority: 'medium',
    createdAt: new Date(2_000),
    complexityScore: null,
  };
  const waitingTask = {
    id: waiting,
    status: waitStatus,
    workflowStatus: waitStatus === 'done' ? 'completed' : 'verify_done',
    updatedAt: waitingSince,
  };
  const db = {
    themeAutoRun: model,
    userSettings: {
      findFirst: async () => ({ autoRunMaxConcurrency: 2, autoRunMaxConcurrencyPerTheme: 2 }),
    },
    workflowQueueItem: { count: async () => 1, findMany: async () => [] },
    taskDependency: { findFirst: async () => null },
    agentExecution: { findMany: async () => [] },
    theme: { findUnique: async () => theme, findMany: async () => [theme] },
    task: {
      findUnique: async ({ where }: { where: { id: number } }) =>
        where.id === waiting ? waitingTask : { workflowStatus: 'plan_approved' },
      findMany: async ({
        where,
        select,
      }: {
        where: Record<string, unknown>;
        select: Record<string, boolean>;
      }) => {
        if (select.priority) return [task];
        if (where.workflowStatus === 'verify_done' && waitStatus === 'in-progress') {
          return [waitingTask];
        }
        if (select.status) return [{ id: running, status: 'in-progress' }];
        return [];
      },
    },
    workflowFile: {
      findUnique: async ({ where }: { where: { taskId_fileType: { taskId: number } } }) => {
        const content = await readPlan(where.taskId_fileType.taskId);
        return content === null ? null : { content };
      },
    },
    gitHubPullRequest: { findMany: openPrs },
  } as unknown as PrismaClient;
  return {
    row,
    writes,
    select: () =>
      selectCompanionTask(db, themeId, 'priority', {
        enqueue,
        readPlan,
        importRelated: async () => false,
      }),
  };
}

beforeEach(() => {
  prFiles = [changedFile];
  openPrPresent = true;
  planReadFails = false;
  candidateStatus = 'todo';
  waitStatus = 'in-progress';
  plans = {
    [running]: '- `rapitas-backend/services/alpha/a.ts`',
    [candidate]: '- `' + changedFile + '`',
  };
  enqueue.mockClear();
});

for (const status of ['todo', 'in-progress']) {
  test(`同伴候補が ${status} でも、CI 待ち PR と重なる間は枠を予約しない`, async () => {
    candidateStatus = status;
    const { select, row, writes } = setup();
    expect((await select()).selected).toBeNull();
    expect(writes).toHaveLength(0);
    expect(row.companionTasksJson).toBeNull();
    expect(enqueue).not.toHaveBeenCalled();
  });
}

test.each([
  ['CI 差分を取得できない', () => (prFiles = null)],
  ['CI 待ちの PR が未登録', () => (openPrPresent = false)],
])('%s 間は選定を保留する', async (_reason, arrange) => {
  arrange();
  const { select, writes } = setup();
  expect((await select()).selected).toBeNull();
  expect(writes).toHaveLength(0);
  expect(enqueue).not.toHaveBeenCalled();
});

test('CI 待ち PR と重ならない計画は選定する', async () => {
  prFiles = ['rapitas-desktop/src/gamma/c.ts'];
  const { select } = setup();
  expect(await select()).toEqual({ selected: candidate });
  expect(enqueue).toHaveBeenCalledTimes(1);
});

test('CI 待ちのタスクが実完了した後は通常 PR のフォールバックを使う', async () => {
  waitStatus = 'done';
  const { select } = setup();
  expect(await select()).toEqual({ selected: candidate });
  expect(enqueue).toHaveBeenCalledTimes(1);
});
