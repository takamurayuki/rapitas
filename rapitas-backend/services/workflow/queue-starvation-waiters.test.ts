/**
 * queue-starvation-waiters.test
 *
 * isDispatchableWaiter は「その待機項目をランナーが実際に発行しうるか」だけを
 * 判定する純関数。飢餓とは「発行できる仕事が待っているのに何も走っていない」
 * ことなので、ランナーが拒否する相手を数えると偽陽性になる(2026-09-27 に 7 回)。
 *
 * bun の mock.module はプロセス全体に効くため、このファイルは単独で実行する。
 */
import { describe, expect, test, mock, beforeEach } from 'bun:test';

const noopLogger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
mock.module('../../config/logger', () => ({
  createLogger: () => noopLogger,
  logger: noopLogger,
  getBackendLogFilePath: () => '/tmp/backend.log',
}));

let queuedTaskIds: number[] = [];
let resultByTaskId = new Map<number, string>();
let liveTaskIds = new Set<number>();
let taskReadFails = false;
let dependencyReadFails = false;
let waitingTaskIds = new Set<number>();
let queueReadFails = false;
let taskRows: Array<{
  id: number;
  status: string;
  workflowStatus: string | null;
  haltReason: string | null;
}> = [];
mock.module('../../config/database', () => ({
  prisma: {
    workflowQueueItem: {
      findMany: async (args: { take?: number }) => {
        if (queueReadFails) throw new Error('db unavailable');
        return queuedTaskIds
          .slice(0, args.take ?? queuedTaskIds.length)
          .map((taskId) => ({ taskId, result: resultByTaskId.get(taskId) ?? null }));
      },
    },
    taskDependency: {
      count: async (args: { where: { taskId: number } }) => {
        if (dependencyReadFails) throw new Error('db unavailable');
        return waitingTaskIds.has(args.where.taskId) ? 1 : 0;
      },
    },
    task: {
      findUnique: async () => ({ workflowStatus: 'draft' }),
      findMany: async () => {
        if (taskReadFails) throw new Error('db unavailable');
        return taskRows;
      },
    },
  },
  ensureDatabaseConnection: () => Promise.resolve(),
}));
mock.module('./auto-run/auto-run-selection', () => ({
  hasLiveExecution: async (_db: unknown, taskId: number) => liveTaskIds.has(taskId),
}));
let heldTaskIds = new Set<number>();
mock.module('./workflow-orchestrator-overlap-guard', () => ({
  isOverlapHeld: (taskId: number) => heldTaskIds.has(taskId),
}));

const { isDispatchableWaiter, resolveQueuedWaiters } = await import('./queue-starvation-waiters');
const { buildParkResult } = await import('./auto-run/parallel/parked-mark');

const PARKED = buildParkResult({
  kind: 'recheck',
  peerTaskIds: [2],
  peerPrNumbers: [],
  files: ['src/a.ts'],
  since: '2026-12-02T00:00:00.000Z',
  until: null,
  reason: 'waiting for a peer',
});

const base = { status: 'todo', workflowStatus: 'draft', haltReason: null };

beforeEach(() => {
  queuedTaskIds = [];
  resultByTaskId = new Map<number, string>();
  liveTaskIds = new Set<number>();
  taskReadFails = false;
  dependencyReadFails = false;
  waitingTaskIds = new Set<number>();
  queueReadFails = false;
  taskRows = [];
  heldTaskIds = new Set<number>();
});

describe('isDispatchableWaiter', () => {
  test('発行対象: 通常の todo / in-progress', () => {
    expect(isDispatchableWaiter(base)).toBe(true);
    expect(
      isDispatchableWaiter({ ...base, status: 'in-progress', workflowStatus: 'in_progress' }),
    ).toBe(true);
  });

  test.each([
    ['halt 済み', { ...base, haltReason: 'budget_cost_exceeded' }],
    ['blocked', { ...base, status: 'blocked' }],
    ['質問待ち', { ...base, workflowStatus: 'awaiting_question' }],
    ['検証完了(マージ待ち)', { ...base, status: 'in-progress', workflowStatus: 'verify_done' }],
    ['done', { ...base, status: 'done' }],
    ['cancelled', { ...base, status: 'cancelled' }],
    ['completed', { ...base, workflowStatus: 'completed' }],
  ])('発行対象外: %s', (_label, task) => {
    expect(isDispatchableWaiter(task)).toBe(false);
  });
});

describe('resolveQueuedWaiters', () => {
  test('通常の待機項目は発行可能として数える', async () => {
    queuedTaskIds = [1111];
    taskRows = [{ id: 1111, ...base, status: 'in-progress', workflowStatus: 'plan_approved' }];
    expect(await resolveQueuedWaiters(1)).toEqual({ working: false, dispatchable: 1 });
  });

  // 2026-09-27 23:52 JST, task 1111: the overlap guard was deliberately holding
  // the implementer because its files were still open in PR #829, and the alert
  // still blamed the dispatcher (`runner_alive_not_dispatching`).
  test('重複保留中の項目は発行可能に数えない（1111 が PR #829 で保留中の事例）', async () => {
    queuedTaskIds = [1111];
    taskRows = [{ id: 1111, ...base, status: 'in-progress', workflowStatus: 'plan_approved' }];
    heldTaskIds = new Set([1111]);
    expect(await resolveQueuedWaiters(1)).toEqual({ working: false, dispatchable: 0 });
  });
});

describe('resolveQueuedWaiters — calendar phase-boundary hold (task 1174)', () => {
  test('会議待ちでフェーズ境界に保留中の項目は発行可能に数えない', async () => {
    const { markTaskCalendarHold, resetCalendarHoldState } =
      await import('../scheduling/calendar-slot/calendar-hold-state');
    resetCalendarHoldState();
    queuedTaskIds = [1200];
    taskRows = [{ id: 1200, ...base, status: 'in-progress', workflowStatus: 'plan_approved' }];
    markTaskCalendarHold(1200, new Date(Date.now() + 60 * 60_000));
    expect(await resolveQueuedWaiters(1)).toEqual({ working: false, dispatchable: 0 });
    resetCalendarHoldState();
  });
});

describe('resolveQueuedWaiters — parked items (task 1690)', () => {
  const ready = { ...base, status: 'in-progress', workflowStatus: 'plan_approved' };

  /** Queue `ids` in age order; the first `parked` of them carry the mark. */
  function queue(ids: number[], parked: number): void {
    queuedTaskIds = ids;
    taskRows = ids.map((id) => ({ id, ...ready }));
    resultByTaskId = new Map(ids.slice(0, parked).map((id) => [id, PARKED]));
  }

  const twentyOne = Array.from({ length: 21 }, (_, i) => i + 1);

  test('待機中の項目だけなら発行可能は 0 件', async () => {
    queue([1, 2], 2);
    expect(await resolveQueuedWaiters(2)).toEqual({ working: false, dispatchable: 0 });
  });

  test('混在では待機中でない項目だけを数える', async () => {
    queue([1, 2, 3], 1);
    resultByTaskId.set(2, '{"phase":"x"}');
    expect(await resolveQueuedWaiters(3)).toEqual({ working: false, dispatchable: 2 });
  });

  test('先頭20件が待機中でも21件目を数える', async () => {
    queue(twentyOne, 20);
    expect(await resolveQueuedWaiters(21)).toEqual({ working: false, dispatchable: 1 });
  });

  test('走査上限は待機中を除いた20件', async () => {
    queue(twentyOne, 0);
    expect(await resolveQueuedWaiters(21)).toEqual({ working: false, dispatchable: 20 });
  });

  test('21件目のタスクで実行が動いていれば working', async () => {
    queue(twentyOne, 20);
    liveTaskIds = new Set([21]);
    expect(await resolveQueuedWaiters(21)).toEqual({ working: true, dispatchable: 0 });
  });

  test('待機中の項目のタスクで実行が動いていれば working のまま', async () => {
    queue([1], 1);
    liveTaskIds = new Set([1]);
    expect(await resolveQueuedWaiters(1)).toEqual({ working: true, dispatchable: 0 });
  });

  test('タスクの読み取りに失敗しても待機中の項目は数えない', async () => {
    queue([1, 2], 1);
    taskReadFails = true;
    expect(await resolveQueuedWaiters(2)).toEqual({ working: false, dispatchable: 1 });
  });

  test('キュー行の読み取りに失敗したら呼び出し側の件数を返す（通知を消さない）', async () => {
    queue([1], 1);
    queueReadFails = true;
    expect(await resolveQueuedWaiters(3)).toEqual({ working: false, dispatchable: 3 });
  });

  test('キュー行が0件なら呼び出し側の件数を返す（既存の挙動）', async () => {
    queue([], 0);
    expect(await resolveQueuedWaiters(3)).toEqual({ working: false, dispatchable: 3 });
  });
});

describe('resolveQueuedWaiters — prerequisite wait without a slot (task 1785)', () => {
  const ready = { ...base, status: 'in-progress', workflowStatus: 'draft' };

  test('依存待ちで枠の無い項目は発行可能に数えない', async () => {
    queuedTaskIds = [1, 2];
    taskRows = [1, 2].map((id) => ({ id, ...ready }));
    waitingTaskIds = new Set([1]);
    expect(await resolveQueuedWaiters(2)).toEqual({ working: false, dispatchable: 1 });
  });

  test('依存が読めない項目は数える（通知を消さない）', async () => {
    queuedTaskIds = [1];
    taskRows = [{ id: 1, ...ready }];
    waitingTaskIds = new Set([1]);
    dependencyReadFails = true;
    expect(await resolveQueuedWaiters(1)).toEqual({ working: false, dispatchable: 1 });
  });
});
