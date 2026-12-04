/**
 * ai-orchestra.awaiting-ci.test
 *
 * The session's completed count follows the same rule as the queue's: an item
 * handed back for a CI wait is not a completion (task 1570).
 */
import { expect, mock, test } from 'bun:test';

const noopLog = { info() {}, warn() {}, error() {}, debug() {} };
mock.module('../../config', () => ({
  prisma: {
    orchestraSession: {
      findUnique: async () => ({
        id: 3,
        status: 'conducting',
        totalTasks: 2,
        startedAt: null,
      }),
    },
  },
  createLogger: () => noopLog,
  logger: noopLog,
}));
mock.module('../../config/logger', () => ({ createLogger: () => noopLog }));

const waitItems = [
  { id: 2, status: 'completed', currentPhase: 'awaiting_ci' },
  { id: 3, status: 'completed', currentPhase: 'awaiting_ci' },
];
let items = waitItems;
mock.module('./workflow-queue', () => ({
  WorkflowQueueService: {
    getInstance: () => ({
      getSessionItems: async () => items,
      getQueueState: async () => ({
        queued: [],
        running: [],
        waitingApproval: [],
        completed: items.filter(
          (item) => item.status === 'completed' && item.currentPhase !== 'awaiting_ci',
        ),
        failed: [],
      }),
    }),
  },
}));
mock.module('./workflow-runner', () => ({
  WorkflowRunner: {
    getInstance: () => ({
      getStatus: () => ({ isRunning: false, activeItems: 0, processedTotal: 0 }),
    }),
  },
}));
mock.module('../communication/realtime-service', () => ({
  realtimeService: { broadcast() {} },
}));

const { AIOrchestra } = await import('./ai-orchestra');

test.each([
  ['CI 待ち', waitItems, 0],
  ['修正実行中', [...waitItems, { id: 4, status: 'running', currentPhase: 'plan_approved' }], 0],
  ['実完了', [...waitItems, { id: 4, status: 'completed', currentPhase: 'verify_done' }], 1],
  [
    '既存のマージ・レビュー保留',
    [
      { id: 1, status: 'completed', currentPhase: 'awaiting_merge' },
      { id: 2, status: 'completed', currentPhase: 'awaiting_review' },
    ],
    2,
  ],
] as const)('%s のセッション完了数を集計する', async (_state, rows, expected) => {
  items = [...rows];
  const orchestra = AIOrchestra.getInstance();
  (orchestra as unknown as { currentSessionId: number }).currentSessionId = 3;

  const state = await orchestra.getState();

  expect(state.session?.completedTasks).toBe(expected);
  expect(state.queue.completed).toBe(expected);
});
