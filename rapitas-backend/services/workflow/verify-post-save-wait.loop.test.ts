/**
 * verify-post-save-wait.loop.test
 *
 * Task 1803 wiring: the item loop hands a released run's item off as completed /
 * post_save_wait without retrying, and the scheduler frees the slot without
 * re-queuing.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';
import type { PrismaClient } from '../../generated/prisma-postgres';
import type { QueueItem } from './workflow-queue';

const noop = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
mock.module('../../config/logger', () => ({
  createLogger: () => noop,
  logger: noop,
  getBackendLogFilePath: () => '/tmp/fake-backend.log',
}));
mock.module('../../config', () => ({ prisma: {} }));

let taskState: Record<string, unknown> | null = null;
mock.module('../task/task-resolver', () => ({
  resolveTaskWorkflowState: async () => taskState,
  taskRowConfirmedAbsent: async () => false,
}));

// --- item loop collaborators ---
mock.module('./workflow-runner-item-claim', () => ({
  claimOf: () => ({ itemId: 9, claimedAt: null }),
  claimAdvance: async (o: unknown) => o,
  handOffAfterAdvance: async () => false,
  isClaimStillOwned: async () => true,
  runIfOwned: async () => ({ ran: true }),
}));
let advance: () => unknown;
const raceWorkflowAdvance = mock(async (..._args: unknown[]) => advance());
const propagateSubtaskCompletion = mock((_taskId: number, _parentId: number | null) => {});
mock.module('./workflow-runner-item-helpers', () => ({
  resolveMaxIterations: () => 5,
  resolvePhaseTimeoutMs: async () => 1_000,
  raceWorkflowAdvance,
  waitBeforeNextPhase: async () => {},
  propagateSubtaskCompletion,
  notifyParentOnSubtaskFailure: async () => {},
}));
mock.module('./workflow-runner-halt-guard', () => ({
  startPhaseUnlessHalted: async (
    _q: unknown,
    _i: unknown,
    _s: unknown,
    _b: unknown,
    start: () => Promise<unknown>,
  ) => start(),
}));
mock.module('./workflow-runner-queue-guard', () => ({ guardQueueWrites: (q: unknown) => q }));
mock.module('./workflow-runner-plan-approval', () => ({ settlePlanCreated: async () => 'break' }));
const settleHeldOrFailedAdvance = mock(async () => true);
mock.module('./workflow-runner-hold-result', () => ({ settleHeldOrFailedAdvance }));
mock.module('./auto-run/ci-wait/ci-repair-handoff', () => ({
  finishRepairImplementation: async () => false,
}));
mock.module('./workflow-runner-item-verify', () => ({ settleVerifyDone: async () => 'break' }));
mock.module('./workflow-runner-verify-settle', () => ({
  deferVerifyItem: async () => true,
  VERIFY_SETTLE_HARD_CAP_MS: 1_000,
}));
mock.module('./verify-review-pending', () => ({
  VERIFY_REVIEW_STATUS: 'in_progress',
  readVerifyReviewGate: async () => null,
  isVerifyReviewPending: () => false,
  waitForVerifyReviewSettled: async () => true,
}));
const breakWallClockStreak = mock(async (_taskId: number, _phase: string) => {});
mock.module('./wall-clock-streak', () => ({
  breakWallClockStreak,
  isWallClockTimeoutError: () => false,
}));

// --- scheduler collaborators ---
mock.module('../observability', () => ({ logCycleEvent: mock(() => {}) }));
mock.module('./blocked-task-write', () => ({
  writeBlockedTask: async () => {},
  writeBlockedTaskWithReason: async () => ({ task: {}, transitionWritten: true }),
  writeBlockedTaskWithReasonInTx: async () => ({ task: {}, transitionWritten: true }),
}));
const enqueue = mock(async () => ({}));
mock.module('./workflow-queue', () => ({
  WorkflowQueueService: { getInstance: () => ({ enqueue }) },
  isTaskTerminalForQueue: () => false,
}));
mock.module('./auto-run/auto-run-hold-check', () => ({
  readAutoRunHold: async () => ({ held: false }),
}));
mock.module('./auto-run/auto-run-selection', () => ({
  COOLDOWN_MS: 0,
  isAwaitingUserAnswer: async () => false,
}));
mock.module('./auto-run/queue-wait-exemption', () => ({ liveOrQueuedBehind: async () => false }));
mock.module('./auto-run/requeue-if-never-executed', () => ({
  requeueIfNeverExecuted: async () => false,
}));
const releaseThemeSlot = mock(async (..._args: unknown[]) => 'head_removed');
const retrackThemeSlot = mock(async () => {});
mock.module('./auto-run/parallel/theme-active-set', () => ({
  releaseThemeSlot,
  retrackThemeSlot,
}));
mock.module('./auto-run/auto-run-notifications', () => ({
  notifyAwaitingUserAnswer: async () => {},
  notifyTaskSkipped: async () => {},
  notifyTaskVanished: async () => {},
}));
mock.module('./auto-run/auto-run-terminal-current', () => ({
  isCancelledCurrent: () => false,
  releaseCancelledCurrent: async () => {},
}));
mock.module('./auto-run/auto-run-lifecycle', () => ({ broadcastAutoRunUpdateImpl: () => {} }));
const selectNext = mock(async () => {});
mock.module('./auto-run/auto-run-advance-select', () => ({
  selectAndEnqueueNextTask: selectNext,
}));
mock.module('./auto-run/auto-run-recovery-history', () => ({
  hasRunawayCancelLoop: async () => false,
  userActedAfter: async () => false,
}));
mock.module('./awaiting-ci-lookup', () => ({
  isTaskAwaitingCi: async () => false,
  readTaskAwaitingCi: async () => false,
  isQueueItemHandedBack: async () => false,
  isItemStillOwned: async () => true,
  listAwaitingCi: async () => [],
}));

const wait = await import('./verify-post-save-wait');
const { runItemPhaseLoop } = await import('./workflow-runner-item-loop');
const { resolveCurrentTaskOutcome } = await import('./auto-run/auto-run-resolve-outcome');

const flush = () => new Promise((resolve) => setImmediate(resolve));
const updateStatus = mock(async (_id: number, _status: string, _extra?: unknown) => true);
const retryIfPossible = mock(async () => 'retried');
const broadcast = mock((_i: number, _t: number, _e: string, _p: string) => {});
const deps = {
  queue: { updateStatus, retryIfPossible },
  orchestrator: {},
  broadcastItemUpdate: broadcast,
  logPhaseTransition: async () => {},
} as unknown as Parameters<typeof runItemPhaseLoop>[0];
const item = { id: 9, taskId: 1, startedAt: new Date() } as unknown as QueueItem;
const runLoop = () =>
  runItemPhaseLoop(deps, item, { currentPhase: 'draft' } as never, new AbortController());

const inProgress = (parentId: number | null = null) => ({
  id: 1,
  status: 'in-progress',
  workflowStatus: 'in_progress',
  workflowMode: null,
  parentId,
});

beforeEach(() => {
  wait.resetPostSaveWait();
  for (const m of [updateStatus, retryIfPossible, broadcast, enqueue, selectNext]) m.mockClear();
  for (const m of [releaseThemeSlot, retrackThemeSlot, settleHeldOrFailedAdvance]) m.mockClear();
  for (const m of [raceWorkflowAdvance, propagateSubtaskCompletion, breakWallClockStreak]) {
    m.mockClear();
  }
  updateStatus.mockImplementation(async () => true);
  taskState = inProgress();
});

describe('item loop: a run released after its verify.md save', () => {
  test('completes the item as post_save_wait, cuts the streak and never retries', async () => {
    advance = () => wait.createPostSaveRelease(1, new Promise(() => {}));
    await runLoop();
    expect(updateStatus.mock.calls).toEqual([[9, 'completed', { currentPhase: 'post_save_wait' }]]);
    expect(broadcast.mock.calls.at(-1)?.[2]).toBe('workflow_completed');
    expect(breakWallClockStreak).toHaveBeenCalledWith(1, 'in_progress', undefined);
    expect(retryIfPossible).not.toHaveBeenCalled();
    expect(settleHeldOrFailedAdvance).not.toHaveBeenCalled();
    expect(raceWorkflowAdvance).toHaveBeenCalledTimes(1);
    // The phase is handed to the race, which only switches limits for in_progress.
    expect(raceWorkflowAdvance.mock.calls[0][3]).toEqual({ phase: 'in_progress' });
  });

  test('no broadcast when the item is no longer ours', async () => {
    updateStatus.mockImplementation(async () => false);
    advance = () => wait.createPostSaveRelease(1, new Promise(() => {}));
    await runLoop();
    expect(broadcast.mock.calls.map((c) => c[2])).not.toContain('workflow_completed');
  });

  test("a subtask's parent is told only once the detached run ends", async () => {
    taskState = inProgress(70);
    let finish!: () => void;
    const execution = new Promise<void>((resolve) => (finish = resolve));
    advance = () => wait.createPostSaveRelease(1, execution);
    await runLoop();
    expect(propagateSubtaskCompletion).not.toHaveBeenCalled();
    finish();
    await flush();
    expect(propagateSubtaskCompletion).toHaveBeenCalledWith(1, 70);
  });

  test('control: an ordinary held result takes the usual settlement', async () => {
    advance = () => ({ success: false, role: 'verifier', status: 'in_progress' });
    await runLoop();
    expect(settleHeldOrFailedAdvance).toHaveBeenCalledTimes(1);
    expect(updateStatus).not.toHaveBeenCalled();
  });
});

describe('scheduler: a post_save_wait item', () => {
  const prisma = {
    workflowQueueItem: {
      findFirst: async () => ({
        id: 9,
        status: 'completed',
        currentPhase: 'post_save_wait',
        errorMessage: null,
        completedAt: new Date(),
      }),
    },
  } as unknown as PrismaClient;
  const resolve = () => resolveCurrentTaskOutcome(prisma, 1, 100, 'priority', 1, new Map());

  test('frees the slot uncounted and selects the next task, without re-queuing', async () => {
    await resolve();
    expect(releaseThemeSlot.mock.calls).toEqual([[prisma, 1, 100, 'released']]);
    expect(selectNext).toHaveBeenCalledTimes(1);
    expect(enqueue).not.toHaveBeenCalled();
    expect(retrackThemeSlot).not.toHaveBeenCalled();
  });

  test('a task that finished meanwhile is counted as completed', async () => {
    taskState = { status: 'done', workflowStatus: 'completed' };
    await resolve();
    expect(releaseThemeSlot.mock.calls).toEqual([[prisma, 1, 100, 'completed']]);
  });
});
