/**
 * workflow-reconciler-requeue.parked.test
 *
 * Task 1600: a task that gave its theme slot back keeps its `queued` item (with
 * the parked mark), so orphan recovery — which sends an in-progress task with
 * no open queue item back to `todo` after 45 minutes — leaves it alone. The
 * same task with its item closed instead (the rejected alternative) would be
 * sent back, which the second case shows.
 */
import { describe, test, expect, mock, beforeEach } from 'bun:test';
import { fakeParkDb } from './auto-run/parallel/__tests__/fake-park-db.test-support';
import { runningRow } from './auto-run/parallel/__tests__/fake-theme-auto-run.test-support';

let db = fakeParkDb({ items: [] });
const taskUpdates: unknown[] = [];
const prismaProxy = {
  get task() {
    return {
      findMany: async () => [{ id: 20, title: '保留中', workflowStatus: 'plan_approved' }],
      update: async (a: unknown) => {
        taskUpdates.push(a);
        return {};
      },
    };
  },
  get workflowQueueItem() {
    return db.prisma.workflowQueueItem;
  },
  get themeAutoRun() {
    return db.prisma.themeAutoRun;
  },
  agentExecution: { findFirst: async () => null, findMany: async () => [] },
  workflowTransition: { count: async () => 0, create: async () => ({}) },
};

const noopLogger = { info: () => {}, error: () => {}, warn: () => {}, debug: () => {} };
mock.module('../../config/database', () => ({
  prisma: prismaProxy,
  ensureDatabaseConnection: () => Promise.resolve(),
}));
mock.module('../../config/logger', () => ({
  createLogger: () => noopLogger,
  logger: noopLogger,
  getBackendLogFilePath: () => '/tmp/backend.log',
}));
mock.module('./transition-recorder', () => ({ recordTransition: async () => {} }));
mock.module('./verify-settle-artifact-recovery', () => ({
  isAwaitingRequiredMerge: () => Promise.resolve(false),
}));

const { requeueOrphanTasks } = await import('./workflow-reconciler-requeue');
const { parkAndReleaseSlot } = await import('./auto-run/parallel/park-release');

beforeEach(() => {
  taskUpdates.length = 0;
  db = fakeParkDb({
    runs: [runningRow({ themeId: 1, currentTaskId: 20, companionTasksJson: '[]' })],
    items: [{ id: 200, taskId: 20, themeId: 1, status: 'running', result: null }],
  });
});

const park = () =>
  parkAndReleaseSlot(
    db.prisma as never,
    {
      taskId: 20,
      themeId: 1,
      itemId: 200,
      workflowStatus: 'plan_approved',
      mark: {
        kind: 'recheck',
        peerTaskIds: [7],
        peerPrNumbers: [],
        files: ['rapitas-backend/a.ts'],
        since: new Date().toISOString(),
        until: null,
        reason: 'parallel re-check waits on task 7',
      },
      fromStatuses: ['running'],
    },
    { afterRelease: () => {} },
  );

describe('requeueOrphanTasks — a parked task is not an orphan', () => {
  test('after the park the task keeps in-progress: nothing is re-queued to todo', async () => {
    expect(await park()).toBe('parked');
    expect(db.runs[0]!.currentTaskId).toBeNull();
    expect(await requeueOrphanTasks(Date.now())).toBe(0);
    expect(taskUpdates).toEqual([]);
  });

  test('the same task with its item closed would be sent back to todo', async () => {
    db.items[0]!.status = 'completed';
    expect(await requeueOrphanTasks(Date.now())).toBe(1);
    expect(taskUpdates).toEqual([
      { where: { id: 20 }, data: expect.objectContaining({ status: 'todo' }) },
    ]);
  });
});
