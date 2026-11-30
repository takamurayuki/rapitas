/**
 * queue-dequeue-candidate-decision テスト（task 1537）
 *
 * 選定済みの候補が claim の直前・最中に人の判断待ちへ変わった場合に、
 * claim（status=running への更新）と実行開始が起きないことを確かめる。
 * 判断の判定そのもの（findPendingDecisionKinds）は差し替え、DB の読み取りは
 * 偽の prisma で再現する。選定や実行枠の集計は #1595 の範囲。
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';

const noop = () => {};
const logger = { info: noop, warn: noop, error: noop, debug: noop, fatal: noop };
mock.module('../../config/logger', () => ({
  createLogger: () => logger,
  logger,
  getBackendLogFilePath: () => '/tmp/backend.log',
}));
mock.module('./queue-theme-guard', () => ({ isQueueThemeRunning: async () => true }));
mock.module('./workflow-orchestrator-overlap-guard', () => ({ isOverlapHeld: () => false }));
const events: Array<Record<string, unknown>> = [];
mock.module('../observability', () => ({
  logCycleEvent: (_e: string, f: Record<string, unknown>) => events.push(f),
}));
mock.module('../task/task-resolver', () => ({
  resolveTaskWorkflowState: async (id: number) => ({
    id,
    status: 'todo',
    workflowStatus: 'draft',
    workflowMode: 'standard',
    parentId: null,
  }),
  taskRowConfirmedAbsent: async () => false,
}));

let pendingKinds: string[] = [];
let checkThrows = false;
mock.module('../supervision/decision-inbox-task-check', () => ({
  findPendingDecisionKinds: async () => {
    if (checkThrows) throw new Error('gh down');
    return pendingKinds;
  },
}));
mock.module('../supervision/decision-inbox-service', () => ({
  ghPrStateFetcher: async () => ({}),
}));

/** Task row the claim reads; `onTx` lets a test change it between the check and the transaction. */
let taskRow = { autoRunExcluded: false, updatedAt: new Date(1000) };
let onTx: () => void = () => {};
/** Open PR rows linked to the task, and its question file — the claim's decision material. */
let prRows: Array<{ id: number; updatedAt: Date }> = [];
let questionFile: { id: number; updatedAt: Date } | null = null;
const runningUpdates: unknown[] = [];
const prisma = {
  task: { findUnique: async () => ({ githubPrId: null, ...taskRow }) },
  gitHubPullRequest: { findMany: async () => prRows.map((r) => ({ ...r, state: 'open' })) },
  workflowFile: { findFirst: async () => (questionFile ? { ...questionFile } : null) },
  workflowQueueItem: {
    count: async () => 0,
    findMany: async () => [],
    findUnique: async () => ({ id: 1, taskId: 10, status: 'queued', result: null }),
    update: async (args: { data: { status: string } }) => {
      if (args.data.status === 'running') runningUpdates.push(args);
      return {
        id: 1,
        taskId: 10,
        status: args.data.status,
        dependencies: '[]',
        queuedAt: new Date(),
      };
    },
  },
  $transaction: async (cb: (tx: unknown) => unknown) => {
    onTx();
    return cb(prisma);
  },
};
mock.module('../../config', () => ({ prisma, createLogger: () => logger, logger }));
const repairQueue = await import('./repair-queue-acquire');
mock.module('./repair-queue-acquire', () => ({
  ...repairQueue,
  canAcquireRepairQueue: async () => true,
  clearAcquiredRepairReceipt: () => null,
}));

const { tryDequeueCandidate } = await import('./queue-dequeue-candidate');

const candidate = {
  id: 1,
  taskId: 10,
  orchestraSessionId: null,
  priority: 50,
  status: 'queued',
  currentPhase: 'draft',
  dependencies: '[]',
  retryCount: 0,
  maxRetries: 3,
  errorMessage: null,
  result: null,
  queuedAt: new Date(0),
  startedAt: null,
  completedAt: null,
} as never;

beforeEach(() => {
  pendingKinds = [];
  checkThrows = false;
  taskRow = { autoRunExcluded: false, updatedAt: new Date(1000) };
  onTx = () => {};
  prRows = [];
  questionFile = null;
  runningUpdates.length = 0;
  events.length = 0;
});

describe('claim refuses a task waiting on a person', () => {
  test('a pending decision not yet reflected in autoRunExcluded blocks the claim', async () => {
    pendingKinds = ['specDecision'];
    expect(await tryDequeueCandidate(candidate, 4)).toBeNull();
    expect(runningUpdates).toHaveLength(0);
    expect(events[0]).toMatchObject({ task: 10, reason: 'awaiting_human_decision' });
  });

  test('an excluded task is not claimed', async () => {
    taskRow.autoRunExcluded = true;
    expect(await tryDequeueCandidate(candidate, 4)).toBeNull();
    expect(runningUpdates).toHaveLength(0);
  });

  test('excluded between the check and the transaction: not claimed', async () => {
    onTx = () => {
      taskRow = { autoRunExcluded: true, updatedAt: new Date(2000) };
    };
    expect(await tryDequeueCandidate(candidate, 4)).toBeNull();
    expect(runningUpdates).toHaveLength(0);
  });

  test('a decision arriving before the transaction (task row changed): not claimed', async () => {
    onTx = () => {
      taskRow = { autoRunExcluded: false, updatedAt: new Date(3000) };
    };
    expect(await tryDequeueCandidate(candidate, 4)).toBeNull();
    expect(runningUpdates).toHaveLength(0);
  });

  // Verify repro 3: linking a PR does not touch Task.updatedAt, so the row time alone missed it.
  test('a PR linked between the check and the transaction: not claimed', async () => {
    onTx = () => {
      prRows = [{ id: 77, updatedAt: new Date(5000) }];
    };
    expect(await tryDequeueCandidate(candidate, 4)).toBeNull();
    expect(runningUpdates).toHaveLength(0);
  });

  test('a linked PR updated (new head) between the check and the transaction: not claimed', async () => {
    prRows = [{ id: 77, updatedAt: new Date(5000) }];
    onTx = () => {
      prRows = [{ id: 77, updatedAt: new Date(6000) }];
    };
    expect(await tryDequeueCandidate(candidate, 4)).toBeNull();
    expect(runningUpdates).toHaveLength(0);
  });

  test('a question written between the check and the transaction: not claimed', async () => {
    onTx = () => {
      questionFile = { id: 5, updatedAt: new Date(7000) };
    };
    expect(await tryDequeueCandidate(candidate, 4)).toBeNull();
    expect(runningUpdates).toHaveLength(0);
  });

  test('unchanged PR and question material: claimed', async () => {
    prRows = [{ id: 77, updatedAt: new Date(5000) }];
    questionFile = { id: 5, updatedAt: new Date(7000) };
    expect(await tryDequeueCandidate(candidate, 4)).not.toBeNull();
    expect(runningUpdates).toHaveLength(1);
  });

  test('a failed check blocks rather than starting the task', async () => {
    checkThrows = true;
    expect(await tryDequeueCandidate(candidate, 4)).toBeNull();
    expect(runningUpdates).toHaveLength(0);
    expect(events[0]).toMatchObject({ reason: 'decision_check_failed' });
  });

  test('nothing pending: claimed as before', async () => {
    expect(await tryDequeueCandidate(candidate, 4)).not.toBeNull();
    expect(runningUpdates).toHaveLength(1);
  });
});
