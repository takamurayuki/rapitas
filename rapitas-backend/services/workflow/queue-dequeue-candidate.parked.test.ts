/**
 * queue-dequeue-candidate.parked.test
 *
 * Task 1600: a parked item (`result` = `{"parked":…}`) stays `queued` so stop
 * and orphan recovery keep seeing it, but it has given its theme slot back —
 * dispatching it would run an implementer with no slot. It must stay queued,
 * untouched (not cancelled by the repair-receipt check either).
 */
import { describe, test, expect, mock, beforeEach } from 'bun:test';

// 実環境の再起動待ちファイルに左右されず、各テストで開始条件を明示する。
let restartWaiting = false;
mock.module('../scheduling/auto-restart-merged-code/restart-wait', () => ({
  isRestartWaitActive: () => restartWaiting,
  getRestartWaitStartedAt: () => (restartWaiting ? 0 : null),
}));
mock.module('./queue-theme-guard', () => ({ isQueueThemeRunning: async () => true }));
mock.module('./workflow-orchestrator-overlap-guard', () => ({ isOverlapHeld: () => false }));
mock.module('../observability', () => ({ logCycleEvent: () => {} }));
const noopLogger = { info() {}, warn() {}, error() {}, debug() {}, fatal() {} };
mock.module('../../config/logger', () => ({
  createLogger: () => noopLogger,
  logger: noopLogger,
  getBackendLogFilePath: () => '/tmp/backend.log',
}));

type Row = Record<string, unknown>;
let stored: Row;
let autoRunExcluded = false;
let transactionCount = 0;
const updates: Row[] = [];
const tx = {
  workflowQueueItem: {
    findUnique: async () => stored,
    count: async () => 0,
    update: async (a: { data: Row }) => {
      updates.push(a.data);
      stored = { ...stored, ...a.data };
      return stored;
    },
  },
  // NOTE: マージで加わった判断材料の照会も再現し、保留確認より前の読取失敗を防ぐ。
  task: {
    findMany: async () => [],
    findUnique: async () => ({ autoRunExcluded, updatedAt: new Date(1000), githubPrId: null }),
  },
  workflowFile: { findFirst: async () => null },
  gitHubPullRequest: { findMany: async () => [] },
};
const prismaMock = {
  ...tx,
  $transaction: async (cb: (t: typeof tx) => unknown) => {
    transactionCount++;
    return cb(tx);
  },
};
mock.module('../supervision/decision-inbox-task-check', () => ({
  findPendingDecisionKinds: async () => [],
}));
mock.module('../supervision/decision-inbox-service', () => ({
  ghPrStateFetcher: async () => ({}),
}));
mock.module('../../config', () => ({
  prisma: prismaMock,
  createLogger: () => noopLogger,
  logger: noopLogger,
  ensureDatabaseConnection: () => Promise.resolve(),
  getDbProvider: () => 'postgresql',
  getInsensitiveMode: () => 'default',
  getProjectRoot: () => '/tmp/rapitas-test',
}));
mock.module('../task/task-resolver', () => ({
  resolveTaskWorkflowState: async () => ({
    id: 10,
    status: 'in-progress',
    workflowStatus: 'plan_approved',
    workflowMode: 'standard',
    parentId: null,
  }),
  taskRowConfirmedAbsent: async () => false,
}));

const { tryDequeueCandidate } = await import('./queue-dequeue-candidate');
const { buildParkResult } = await import('./auto-run/parallel/parked-mark');
const { noteRestartHold } =
  await import('../scheduling/auto-restart-merged-code/boundary/restart-hold-state');
const { recordUiRequest } =
  await import('../scheduling/auto-restart-merged-code/ui-activity-tracker');

const PARKED = buildParkResult({
  kind: 'recheck',
  peerTaskIds: [7],
  peerPrNumbers: [],
  files: ['a/b.ts'],
  since: '2026-11-28T11:00:00.000Z',
  until: null,
  reason: 'test',
});
const row = (result: string | null) => ({
  id: 1,
  taskId: 10,
  themeId: 1,
  orchestraSessionId: null,
  priority: 50,
  status: 'queued',
  currentPhase: 'plan_approved',
  dependencies: '[]',
  retryCount: 0,
  maxRetries: 3,
  errorMessage: null,
  result,
  queuedAt: new Date('2026-11-28T10:00:00Z'),
  startedAt: null,
  completedAt: null,
  createdAt: new Date('2026-11-28T10:00:00Z'),
  updatedAt: new Date('2026-11-28T10:00:00Z'),
});

beforeEach(() => {
  updates.length = 0;
  restartWaiting = false;
  autoRunExcluded = false;
  transactionCount = 0;
});

describe('tryDequeueCandidate — parked items', () => {
  test('a parked item is not dispatched and is left untouched', async () => {
    stored = row(PARKED);
    const result = await tryDequeueCandidate(row(PARKED) as never, 5);
    expect(result).toBeNull();
    expect(updates).toEqual([]);
    expect(stored.status).toBe('queued');
    expect(stored.result).toBe(PARKED);
  });

  test('a mark written after the candidate was read still stops the dispatch', async () => {
    stored = row(PARKED);
    const result = await tryDequeueCandidate(row(null) as never, 5);
    expect(result).toBeNull();
    expect(updates).toEqual([]);
    expect(transactionCount).toBe(1);
  });

  test('待機印がなくても手動除外されたタスクは実行しない', async () => {
    autoRunExcluded = true;
    stored = row(null);
    expect(await tryDequeueCandidate(row(null) as never, 5)).toBeNull();
    expect(updates).toEqual([]);
    expect(transactionCount).toBe(0);
  });

  test('an unmarked item is still dispatched', async () => {
    stored = row(null);
    const result = await tryDequeueCandidate(row(null) as never, 5);
    expect(result).not.toBeNull();
    expect(stored.status).toBe('running');
  });

  test('再起動待ちの間は、待機印のない項目も取り出さない', async () => {
    restartWaiting = true;
    stored = row(null);
    expect(await tryDequeueCandidate(row(null) as never, 5)).toBeNull();
    expect(updates).toEqual([]);
    expect(stored.status).toBe('queued');
  });

  // Task 1685: the UI release reopens dispatch, never the park rule.
  test('画面利用で解放した再起動待ちでも、待機印のある項目は取り出さない', async () => {
    restartWaiting = true;
    noteRestartHold('ui-active-deferred', Date.now());
    recordUiRequest(Date.now());
    stored = row(PARKED);
    expect(await tryDequeueCandidate(row(PARKED) as never, 5)).toBeNull();
    expect(updates).toEqual([]);
    stored = row(null);
    expect(await tryDequeueCandidate(row(null) as never, 5)).not.toBeNull();
  });
});
