/**
 * ci-wait-detectors.test
 *
 * Task 1554, example-table row 6: while A waits for CI (its queue item was
 * released as `awaiting_ci`, the theme runs B), the zero_progress, stall
 * (reconciler sweep and scheduler stall guard) and queue-starvation detectors
 * must report nothing about A and send no warning notification. Quiet cycle
 * events such as `theme.waiting_for_merge` are allowed and not counted.
 * The hang backstop case lives in ci-wait-outcome.test.ts (it needs the
 * scheduler harness, whose module mocks collide with these).
 */
import { describe, test, expect, mock, beforeEach } from 'bun:test';
import { ZERO_PROGRESS_THRESHOLD_MS, RUNNING_ITEM_STALE_MS } from '../../../queue-stall-policy';

const THEME = 49;
const A = 1530;
const B = 1531;
const NOW = 1_800_000_000_000;

type Item = {
  id: number;
  taskId: number;
  themeId: number;
  status: string;
  startedAt: Date;
  priority?: number;
  queuedAt?: Date;
};
let items: Item[] = [];
// Rows for the starvation waiter weighing (task.findMany); [] = nothing halted.
let taskRows: Array<{ id: number; status: string; workflowStatus: string; haltReason: null }> = [];
// The theme's running set, read by the CI-repair gate (task 1554 re-plan).
let setRow = { currentTaskId: B as number | null, companionTasksJson: '[]' };
let currentTaskId = B;

const noopLogger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
const executionCountCalls: number[] = [];

function matchItem(i: Item, where: Record<string, unknown> = {}): boolean {
  const w = where as {
    status?: string | { in: string[] };
    startedAt?: { lt: Date };
    taskId?: { in: number[] };
  };
  if (typeof w.status === 'string' && i.status !== w.status) return false;
  if (w.status && typeof w.status === 'object' && !w.status.in.includes(i.status)) return false;
  if (w.startedAt && !(i.startedAt < w.startedAt.lt)) return false;
  if (w.taskId && !w.taskId.in.includes(i.taskId)) return false;
  return true;
}

const prisma = {
  workflowQueueItem: {
    findMany: async ({ where }: { where?: Record<string, unknown> } = {}) =>
      items.filter((i) => matchItem(i, where)),
    count: async ({ where }: { where?: Record<string, unknown> } = {}) =>
      items.filter((i) => matchItem(i, where)).length,
    findFirst: async () => null,
    updateMany: async ({ where }: { where: { id: number } }) => {
      const item = items.find((i) => i.id === where.id && i.status === 'running');
      if (item) item.status = 'cancelled';
      return { count: item ? 1 : 0 };
    },
  },
  task: {
    // Nothing is halted or blocked: A sits at in-progress + verify_done.
    findMany: async () => taskRows,
    findUnique: async () => ({ status: 'in-progress', workflowStatus: 'verify_done' }),
  },
  themeAutoRun: {
    findFirst: async () => ({ themeId: THEME, enabled: true, status: 'running', ...setRow }),
  },
  workflowTransition: {
    // A's latest ci_repair transition, just before its repair item was queued.
    findFirst: async () => ({ createdAt: new Date(NOW - 1_000) }),
  },
  agentExecution: {
    count: async ({ where }: { where: { session: { config: { taskId: number } } } }) => {
      const taskId = where.session.config.taskId;
      executionCountCalls.push(taskId);
      return taskId === B ? 1 : 0;
    },
    findFirst: async () => null,
  },
};

const notifyZeroProgress = mock(() => Promise.resolve());
const notifyStallReleased = mock(() => Promise.resolve());
const notifyQueueStarvation = mock(() => Promise.resolve());
const notifyQueueStalledRunnerAlive = mock(() => Promise.resolve());
const logCycleEvent = mock((_e: string, _f?: Record<string, unknown>) => {});

mock.module('../../../../../config/logger', () => ({
  getBackendLogFilePath: () => '/tmp/backend.log',
  logger: noopLogger,
  createLogger: () => noopLogger,
}));
mock.module('../../../../../config/database', () => ({
  prisma,
  ensureDatabaseConnection: () => Promise.resolve(),
}));
// task-resolver stays real: it reads task.findUnique from the prisma fake above.
mock.module('../../../workflow-runner', () => ({
  WorkflowRunner: {
    getInstance: () => ({
      startProcessing: () => Promise.resolve(),
      isProcessing: () => false,
      releaseQueueItem: () => {},
    }),
  },
}));
mock.module('../../theme-auto-run-service', () => ({
  findByStatuses: async () => [{ themeId: THEME, currentTaskId, status: 'running' }],
}));
mock.module('../../auto-run-selection', () => ({ hasLiveExecution: async () => false }));
mock.module('../../queue-wait-exemption', () => ({ liveOrQueuedBehind: async () => false }));
mock.module('../../../auto-run-no-selection-watch', () => ({
  checkNoSelectionProgress: async () => 'quiet',
  resetNoSelectionEpisode: () => {},
}));
mock.module('../../auto-run-notifications', () => ({
  notifyZeroProgressWhileRunning: notifyZeroProgress,
  notifyStallReleased,
  notifyQueueStarvation,
  notifyQueueStalledRunnerAlive,
}));
mock.module('../../../../observability', () => ({
  logCycleEvent,
  getCycleLogFilePath: () => '/tmp/cycle.ndjson',
}));

const { detectZeroProgressWhileRunning, resetZeroProgressTracker } =
  await import('../../../workflow-reconciler-zero-progress');
const { sweepStaleRunningItems, detectQueueStarvation, resetQueueStarvationTracker } =
  await import('../../../workflow-reconciler-queue-stall');
const { releaseStaleActiveItems } = await import('../../auto-run-stall-guard');

/** A was released for CI two hours ago; B runs in the theme. */
function seedCiWait(aStatus = 'completed'): void {
  items = [
    { id: 4687, taskId: A, themeId: THEME, status: aStatus, startedAt: new Date(NOW - 7_200_000) },
    { id: 4690, taskId: B, themeId: THEME, status: 'running', startedAt: new Date(NOW - 60_000) },
  ];
}

beforeEach(() => {
  resetZeroProgressTracker();
  resetQueueStarvationTracker();
  notifyZeroProgress.mockClear();
  notifyStallReleased.mockClear();
  notifyQueueStarvation.mockClear();
  notifyQueueStalledRunnerAlive.mockClear();
  logCycleEvent.mockClear();
  executionCountCalls.length = 0;
  currentTaskId = B;
  taskRows = [];
  setRow = { currentTaskId: B, companionTasksJson: '[]' };
  seedCiWait();
});

describe('CI 待ちの A について検知が 0 件（例の表 6 行目）', () => {
  test('zero_progress: A は動作中集合の外なので見られず、件数 0・通知 0', async () => {
    expect(await detectZeroProgressWhileRunning(NOW)).toBe(0);
    expect(await detectZeroProgressWhileRunning(NOW + ZERO_PROGRESS_THRESHOLD_MS + 1)).toBe(0);
    expect(executionCountCalls).not.toContain(A);
    expect(notifyZeroProgress).not.toHaveBeenCalled();
  });

  test('zero_progress: 手放す直前の窓（A がまだ先頭）でも静かなイベントだけで件数 0', async () => {
    currentTaskId = A;
    expect(await detectZeroProgressWhileRunning(NOW)).toBe(0);
    expect(await detectZeroProgressWhileRunning(NOW + ZERO_PROGRESS_THRESHOLD_MS + 1)).toBe(0);
    expect(notifyZeroProgress).not.toHaveBeenCalled();
    expect(logCycleEvent).toHaveBeenCalledWith(
      'theme.waiting_for_merge',
      expect.objectContaining({ task: A }),
    );
  });

  test('queue-stall（掃除）: A の項目は completed なので cancel されず、件数 0・通知 0', async () => {
    expect(await sweepStaleRunningItems(NOW)).toBe(0);
    expect(items.find((i) => i.taskId === A)?.status).toBe('completed');
    expect(notifyStallReleased).not.toHaveBeenCalled();
  });

  test('対照: 旧来のように A の項目が running のまま残ると掃除の対象になる', async () => {
    seedCiWait('running');
    expect(NOW - items[0].startedAt.getTime()).toBeGreaterThan(RUNNING_ITEM_STALE_MS);
    expect(await sweepStaleRunningItems(NOW)).toBeGreaterThan(0);
  });

  test('queue-stall（飢餓）: A に active な項目はなく、件数 0・通知 0', async () => {
    expect(await detectQueueStarvation(NOW)).toBe(0);
    items = items.filter((i) => i.taskId === A); // B finished too: running 0, queued 0
    expect(await detectQueueStarvation(NOW)).toBe(0);
    expect(await detectQueueStarvation(NOW + 3_600_000)).toBe(0);
    expect(notifyQueueStarvation).not.toHaveBeenCalled();
    expect(notifyQueueStalledRunnerAlive).not.toHaveBeenCalled();
  });

  test('stall（停滞ガード）: A は終端でなく active な項目もないので 0 件', async () => {
    expect(await releaseStaleActiveItems(prisma as never, THEME, A, [])).toBe(0);
    expect(notifyStallReleased).not.toHaveBeenCalled();
  });

  test('queue-stall（飢餓）: テーマ内の枠の予約を待つ CI 修正だけが queued なら飢餓にしない', async () => {
    // Theme full (head is another task); A's repair waits at the gate, nothing runs.
    setRow = { currentTaskId: 1599, companionTasksJson: '[]' };
    items = [
      {
        id: 4700,
        taskId: A,
        themeId: THEME,
        status: 'queued',
        startedAt: new Date(NOW),
        priority: 60,
        queuedAt: new Date(NOW),
      },
    ];
    taskRows = [
      { id: A, status: 'in-progress', workflowStatus: 'plan_approved', haltReason: null },
    ];
    expect(await detectQueueStarvation(NOW)).toBe(0);
    expect(await detectQueueStarvation(NOW + 3_600_000)).toBe(0);
    expect(notifyQueueStarvation).not.toHaveBeenCalled();
    expect(notifyQueueStalledRunnerAlive).not.toHaveBeenCalled();
  });

  test('対照: 予約済みで取り出せる修正が待ち続けるなら、従来どおり飢餓として扱う', async () => {
    setRow = { currentTaskId: A, companionTasksJson: '[]' };
    items = [
      {
        id: 4700,
        taskId: A,
        themeId: THEME,
        status: 'queued',
        startedAt: new Date(NOW),
        priority: 60,
        queuedAt: new Date(NOW),
      },
    ];
    taskRows = [
      { id: A, status: 'in-progress', workflowStatus: 'plan_approved', haltReason: null },
    ];
    expect(await detectQueueStarvation(NOW)).toBe(0);
    expect(await detectQueueStarvation(NOW + 3_600_000)).toBe(1);
  });
});
