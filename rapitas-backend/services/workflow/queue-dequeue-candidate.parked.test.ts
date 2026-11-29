/**
 * queue-dequeue-candidate.parked.test
 *
 * Task 1600: a parked item (`result` = `{"parked":…}`) stays `queued` so stop
 * and orphan recovery keep seeing it, but it has given its theme slot back —
 * dispatching it would run an implementer with no slot. It must stay queued,
 * untouched (not cancelled by the repair-receipt check either).
 */
import { describe, test, expect, mock, beforeEach } from 'bun:test';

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
  task: { findMany: async () => [] },
};
const prismaMock = { ...tx, $transaction: async (cb: (t: typeof tx) => unknown) => cb(tx) };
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
  });

  test('an unmarked item is still dispatched', async () => {
    stored = row(null);
    const result = await tryDequeueCandidate(row(null) as never, 5);
    expect(result).not.toBeNull();
    expect(stored.status).toBe('running');
  });
});
