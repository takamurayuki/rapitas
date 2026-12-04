/**
 * theme-auto-run-waits.test
 *
 * GET /themes/:id/auto-run lists the tasks waiting for a plan approval (task 1738): also while
 * the theme is idle, without the ones that still hold a slot, and without changing `awaitingCi`.
 * Both lookups run for real on top of a fake database.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';

const SINCE = '2026-12-03T00:00:00.000Z';
const HOLD_CAUSE = 'verify_awaiting_required_merge';

let waitingIds: number[] = [];
let failApproval = false;
const autoRunState: {
  status: string;
  currentTaskId: number | null;
  companionTasksJson: string | null;
} = { status: 'idle', currentTaskId: null, companionTasksJson: null };

const db = {
  task: {
    count: async () => 0,
    findUnique: async ({ where }: { where: { id: number } }) => ({
      id: where.id,
      title: `task ${where.id}`,
      status: 'in-progress',
      workflowStatus: 'verify_done',
      haltReason: null,
    }),
    findMany: async ({ where }: { where: { themeId?: number; workflowStatus?: string } }) => {
      if (where.themeId === undefined) return [];
      if (where.workflowStatus === 'plan_created') {
        if (failApproval) throw new Error('db down');
        return waitingIds.map((id) => ({ id, title: `task ${id}` }));
      }
      return [{ id: 30, title: 'task 30', updatedAt: new Date(SINCE) }];
    },
  },
  workflowQueueItem: {
    findMany: async () =>
      waitingIds.map((id) => ({
        id,
        taskId: id,
        status: 'queued',
        result: JSON.stringify({ parked: { kind: 'approval', since: SINCE } }),
        updatedAt: new Date(SINCE),
      })),
  },
  workflowTransition: {
    findFirst: async () => ({ cause: HOLD_CAUSE }),
    findMany: async () => [],
  },
};
const noopLog = () => ({ info() {}, warn() {}, error() {}, debug() {} });
mock.module('../../config', () => ({ prisma: db }));
mock.module('../../config/logger', () => ({ createLogger: noopLog }));
mock.module('../../services/observability', () => ({ logCycleEvent() {} }));
mock.module('../../services/workflow/auto-run/theme-auto-run-scheduler', () => ({
  ThemeAutoRunScheduler: { getInstance: () => ({ start() {} }) },
}));
mock.module('../../services/workflow/auto-run/theme-auto-run-service', () => ({
  getOrCreateAutoRun: async () => autoRunState,
  startAutoRun: async () => autoRunState,
  pauseAutoRun: async () => autoRunState,
  stopAutoRun: async () => autoRunState,
  toPublicAutoRunState: (s: unknown) => s,
}));
mock.module('../../services/workflow/auto-run/auto-run-rework-summary', () => ({
  loadReworkSummary: async () => null,
  summarizeRework: () => null,
}));

const { themeAutoRunRoutes } = await import('./theme-auto-run');

async function get() {
  const response = await themeAutoRunRoutes.handle(
    new Request('http://localhost/themes/18/auto-run', { method: 'GET' }),
  );
  const body = (await response.json()) as {
    success: boolean;
    awaitingCi: Array<{ taskId: number }>;
    awaitingApproval: Array<{
      taskId: number;
      title: string;
      cause: string;
      detail: string | null;
      since: string;
    }>;
  };
  expect(response.status).toBe(200);
  expect(body.success).toBe(true);
  return body;
}

beforeEach(() => {
  waitingIds = [7, 8, 9];
  failApproval = false;
  Object.assign(autoRunState, { status: 'idle', currentTaskId: null, companionTasksJson: null });
});

describe('GET /themes/:id/auto-run — awaitingApproval', () => {
  test('lists the approval waits while the theme is idle, a leftover pick included', async () => {
    waitingIds = [7];
    autoRunState.currentTaskId = 7;

    expect((await get()).awaitingApproval).toEqual([
      { taskId: 7, title: 'task 7', cause: 'manual_approval', detail: null, since: SINCE },
    ]);
  });

  test('leaves out the head and companions that still hold a slot while running', async () => {
    Object.assign(autoRunState, {
      status: 'running',
      currentTaskId: 7,
      companionTasksJson: JSON.stringify([{ taskId: 8, since: 1 }]),
    });

    expect((await get()).awaitingApproval.map((e) => e.taskId)).toEqual([9]);
  });

  test('is empty when nothing waits', async () => {
    waitingIds = [];
    expect((await get()).awaitingApproval).toEqual([]);
  });

  test('a failed read leaves the list empty and keeps awaitingCi', async () => {
    failApproval = true;
    const body = await get();
    expect(body.awaitingApproval).toEqual([]);
    expect(body.awaitingCi.map((e) => e.taskId)).toEqual([30]);
  });
});
