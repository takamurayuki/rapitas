/**
 * auto-run-advance-scope.strict.test
 *
 * Task 1568: the scope-overlap context turns strict exactly while a task of the theme waits for CI.
 */
import { describe, test, expect, mock, beforeEach } from 'bun:test';
import type { PrismaClient } from '../../../generated/prisma-postgres';
import {
  fakeThemeAutoRun,
  runningRow,
} from './parallel/__tests__/fake-theme-auto-run.test-support';

const waitPr = { prNumber: 5, linkedTaskId: 7, createdAt: new Date(1_000) };
let files: string[] | null = ['frontend/src/card.ts'];
let openPrs = [waitPr];
mock.module('./open-pr-files-cache', () => ({
  getPrChangedFiles: mock(async () => files ?? []),
  getCurrentCiWaitPrFiles: mock(async () => files),
  getOpenAutoPrsForRepository: mock(async () => openPrs),
}));
let waiting: Array<{ taskId: number; since?: string }> = [];
let planUnavailable = false;
let waitLookupUnavailable = false;
const listViaDefaultClient = mock(async () => waiting);
mock.module('../awaiting-ci-lookup', () => ({
  listAwaitingCi: listViaDefaultClient,
  readTaskAwaitingCi: async (taskId: number) => {
    if (waitLookupUnavailable) throw new Error('CI 待ちの遷移を読み取れません');
    return waiting.some((entry) => entry.taskId === taskId);
  },
  isTaskAwaitingCi: mock(async () => false),
  isQueueItemHandedBack: mock(async () => false),
}));
mock.module('../../observability', () => ({ logCycleEvent: () => {} }));
mock.module('../workflow-file-utils', () => ({ readWorkflowFile: readPlan }));

async function readPlan(taskId: number) {
  return taskId === 8 ? '- `backend/services/queue.ts`' : '- `frontend/src/card.ts`';
}

const { buildScopeOverlapContext } = await import('./auto-run-advance-scope');
const { selectCompanionTask } = await import('./parallel/companion-selection');

const waitingTasks = async () => waiting.map(({ taskId }) => ({ id: taskId }));
const prisma = {
  theme: { findUnique: mock(async () => ({ workingDirectory: '/repo' })) },
  task: { findMany: waitingTasks },
} as unknown as PrismaClient;

beforeEach(() => {
  waiting = [];
  listViaDefaultClient.mockClear();
  planUnavailable = false;
  waitLookupUnavailable = false;
  files = ['frontend/src/card.ts'];
  openPrs = [waitPr];
});

describe('buildScopeOverlapContext — strict', () => {
  test('候補が空なら呼び出し元の DB だけで CI 待ちの照会を終える', async () => {
    const findMany = mock(async () => []);
    const client = { ...prisma, task: { findMany } } as unknown as PrismaClient;

    expect(await buildScopeOverlapContext(client, 1, [])).toBeUndefined();
    expect(findMany).toHaveBeenCalledTimes(1);
    expect(listViaDefaultClient).not.toHaveBeenCalled();
  });

  test('a CI-waiting task of the theme makes the overlap wait strict', async () => {
    waiting = [{ taskId: 7, since: new Date(1_000).toISOString() }];
    const ctx = await buildScopeOverlapContext(prisma, 1, [waitPr]);
    expect(ctx?.strict).toBe(true);
    expect(ctx?.openPrFiles).toEqual(['frontend/src/card.ts']);
  });

  test('nothing waiting keeps the legacy starvation fallback', async () => {
    const ctx = await buildScopeOverlapContext(prisma, 1, [{ prNumber: 5 }]);
    expect(ctx?.strict).toBe(false);
  });

  test('CI 待ちの PR が未登録なら次の選定を保留する', async () => {
    waiting = [{ taskId: 7 }];
    // D13 に従い、未登録の PR は変更範囲を確認できるまで選定を保留する。
    expect(await buildScopeOverlapContext(prisma, 1, [])).toMatchObject({ ciWaitUnknown: true });
  });
});

const select = (status: string) => {
  const row = runningRow({ currentTaskId: 8 });
  const { model, writes } = fakeThemeAutoRun([row]);
  const enqueue = mock(async () => {});
  const theme = { id: 1, workingDirectory: '/repo' };
  const task = {
    id: 9,
    status,
    workflowStatus: 'plan_approved',
    priority: 'medium',
    createdAt: new Date(2_000),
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
      findUnique: async () => task,
      findMany: async ({
        where,
        select,
      }: {
        where: Record<string, unknown>;
        select: Record<string, boolean>;
      }) => {
        if (where.workflowStatus === 'verify_done') return waitingTasks();
        if (select.priority) return [task];
        if (select.status) return [{ id: 8, status: 'in-progress' }];
        return [];
      },
    },
    workflowFile: {
      findUnique: async () => {
        if (planUnavailable) throw new Error('計画を読み取れません');
        return { content: await readPlan(9) };
      },
    },
  } as unknown as PrismaClient;
  return {
    writes,
    enqueue,
    result: selectCompanionTask(db, 1, 'priority', {
      enqueue,
      readPlan,
      importRelated: async () => false,
    }),
  };
};

test.each(['todo', 'in-progress'])(
  'CI 待ち PR と重なる同伴候補 %s は予約しない',
  async (status) => {
    waiting = [{ taskId: 7, since: new Date(1_000).toISOString() }];
    const { result, writes, enqueue } = select(status);
    expect((await result).selected).toBeNull();
    expect(writes).toHaveLength(0);
    expect(enqueue).not.toHaveBeenCalled();
  },
);

test('CI 待ち PR の差分が不明なら予約しない', async () => {
  waiting = [{ taskId: 7 }];
  files = null;
  const { result, writes, enqueue } = select('todo');
  expect((await result).selected).toBeNull();
  expect(writes).toHaveLength(0);
  expect(enqueue).not.toHaveBeenCalled();
});

test('CI 待ちの PR が未登録なら同伴候補の予約と投入を保留する', async () => {
  waiting = [{ taskId: 7 }];
  openPrs = [];
  const { result, writes, enqueue } = select('todo');
  expect(await result).toEqual({ selected: null, reason: 'all_overlap_deferred' });
  expect(writes).toHaveLength(0);
  expect(enqueue).not.toHaveBeenCalled();
});

test('CI 待ちのタスクが実完了した後は通常 PR のフォールバックで同伴を投入する', async () => {
  waiting = [{ taskId: 7 }];
  expect((await select('todo').result).selected).toBeNull();

  waiting = [];
  const { result, writes, enqueue } = select('todo');
  expect(await result).toEqual({ selected: 9 });
  expect(writes).toHaveLength(1);
  expect(enqueue).toHaveBeenCalledTimes(1);
});

test('CI 待ちの遷移照会に失敗した場合は予約を保留し、次の選定で再評価する', async () => {
  waiting = [{ taskId: 7 }];
  files = ['desktop/src/window.ts'];
  waitLookupUnavailable = true;
  const { result, writes, enqueue } = select('todo');
  expect(await result).toEqual({ selected: null, reason: 'all_overlap_deferred' });
  expect(writes).toHaveLength(0);
  expect(enqueue).not.toHaveBeenCalled();
  expect(listViaDefaultClient).not.toHaveBeenCalled();

  waitLookupUnavailable = false;
  expect(await select('todo').result).toEqual({ selected: 9 });
});

test('CI 待ち PR と重ならない同伴候補は選定して投入する', async () => {
  waiting = [{ taskId: 7 }];
  files = ['desktop/src/window.ts'];
  const { result, enqueue } = select('todo');
  expect(await result).toEqual({ selected: 9 });
  expect(enqueue).toHaveBeenCalledTimes(1);
});

test('CI 待ち PR があり候補の計画を読めない場合は予約しない', async () => {
  waiting = [{ taskId: 7 }];
  planUnavailable = true;
  const { result, writes, enqueue } = select('in-progress');
  expect((await result).selected).toBeNull();
  expect(writes).toHaveLength(0);
  expect(enqueue).not.toHaveBeenCalled();
});
