/**
 * auto-run-card-status — CI wait and CI-repair preemption (task 1554)
 *
 * A task whose slot was released while its PR waits for CI shows 「CI 待ち」,
 * a running task asked to yield to a red-CI repair shows 「CI 修正のため中断中」,
 * and neither is confused with 次に着手 (autoRunCurrent alone). A task sitting
 * at verify_done for a conflict resolver (`awaiting_merge`) is not CI wait.
 */
import { describe, test, expect, beforeEach } from 'bun:test';
import type { PrismaClient } from '../../generated/prisma-postgres';
import { attachAutoRunCardStatus, type TaskLikeForAutoRunCardStatus } from './auto-run-card-status';
import {
  __resetPreemptMarksForTests,
  setPreemptMark,
} from '../workflow/auto-run/ci-wait/ci-repair-preempt-state';

const devTheme = { isDevelopment: true, workingDirectory: 'C:/Projects/rapitas' };
const A = 1530; // CI wait
const B = 1531; // theme head

type QueueRow = { taskId: number; status: string; currentPhase: string | null };

function prismaWith(latestItems: QueueRow[], onItemsRead?: () => void): PrismaClient {
  return {
    themeAutoRun: { findMany: async () => [{ themeId: 49, currentTaskId: B }] },
    workflowQueueItem: {
      findMany: async ({ where }: { where: { taskId?: { in: number[] } } }) => {
        if (where.taskId) {
          onItemsRead?.();
          return latestItems.filter((i) => where.taskId?.in.includes(i.taskId));
        }
        return [{ taskId: B }];
      },
    },
    userSettings: { findFirst: async () => ({ autoRunMaxConcurrency: 2 }) },
  } as unknown as PrismaClient;
}

function tasks(aWorkflowStatus = 'verify_done'): TaskLikeForAutoRunCardStatus[] {
  return [
    {
      id: A,
      themeId: 49,
      parentId: null,
      status: 'in-progress',
      workflowStatus: aWorkflowStatus,
      theme: devTheme,
    },
    {
      id: B,
      themeId: 49,
      parentId: null,
      status: 'in-progress',
      workflowStatus: 'in_progress',
      theme: devTheme,
    },
  ];
}

beforeEach(() => __resetPreemptMarksForTests());

describe('CI 待ち・CI 修正のため中断中のカード状態', () => {
  test('awaiting_ci で手放したタスクは CI 待ちで、次に着手ではない', async () => {
    const [a, b] = await attachAutoRunCardStatus(
      prismaWith([{ taskId: A, status: 'completed', currentPhase: 'awaiting_ci' }]),
      tasks(),
    );
    expect(a.autoRunAwaitingCi).toBe(true);
    expect(a.autoRunCurrent).toBe(false);
    expect(a.autoRunQueued).toBe(false);
    expect(b.autoRunCurrent).toBe(true);
    expect(b.autoRunAwaitingCi).toBe(false);
    expect(b.autoRunPreemptedForCiRepair).toBe(false);
  });

  test('中断を求められた先頭は CI 修正のため中断中（次に着手と区別）', async () => {
    setPreemptMark(B, { repairTaskId: A, themeId: 49, requestedAt: 0, state: 'parked' });
    const [, b] = await attachAutoRunCardStatus(prismaWith([]), tasks());
    expect(b.autoRunCurrent).toBe(true);
    expect(b.autoRunPreemptedForCiRepair).toBe(true);
  });

  test('競合解消待ち（awaiting_merge）は CI 待ちにしない', async () => {
    const [a] = await attachAutoRunCardStatus(
      prismaWith([{ taskId: A, status: 'completed', currentPhase: 'awaiting_merge' }]),
      tasks(),
    );
    expect(a.autoRunAwaitingCi).toBe(false);
  });

  test('verify_done の候補がなければ項目を引かない', async () => {
    let reads = 0;
    const [a] = await attachAutoRunCardStatus(
      prismaWith([], () => reads++),
      tasks('in_progress'),
    );
    expect(reads).toBe(0);
    expect(a.autoRunAwaitingCi).toBe(false);
  });
});

describe('進み具合の帯の activeTasks（decorateActiveTasksWithCiState）', () => {
  test('中断中の先頭に ciState を付け、CI 待ちのタスクを awaiting_ci で末尾に足す', async () => {
    const { decorateActiveTasksWithCiState } =
      await import('../workflow/auto-run/ci-wait/ci-wait-status');
    setPreemptMark(B, { repairTaskId: A, themeId: 49, requestedAt: 0, state: 'requested' });
    const prisma = {
      task: {
        findMany: async () => [
          { id: A, title: 'A', status: 'in-progress', workflowStatus: 'verify_done' },
        ],
      },
      workflowQueueItem: {
        findMany: async () => [{ taskId: A, status: 'completed', currentPhase: 'awaiting_ci' }],
      },
    } as unknown as PrismaClient;
    const out = await decorateActiveTasksWithCiState(prisma, 49, [
      { id: B, title: 'B', role: 'head' },
    ]);
    expect(out).toEqual([
      { id: B, title: 'B', role: 'head', ciState: 'preempted_for_ci_repair' },
      { id: A, title: 'A', role: 'awaiting_ci', ciState: 'awaiting_ci' },
    ]);
  });

  test('照会に失敗しても元の一覧のまま返す', async () => {
    const { decorateActiveTasksWithCiState } =
      await import('../workflow/auto-run/ci-wait/ci-wait-status');
    const prisma = {
      task: {
        findMany: async () => {
          throw new Error('db down');
        },
      },
    } as unknown as PrismaClient;
    const out = await decorateActiveTasksWithCiState(prisma, 49, [
      { id: B, title: 'B', role: 'head' },
    ]);
    expect(out).toEqual([{ id: B, title: 'B', role: 'head' }]);
  });
});
