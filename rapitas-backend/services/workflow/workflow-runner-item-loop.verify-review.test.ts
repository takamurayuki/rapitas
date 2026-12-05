/**
 * workflow-runner-item-loop.verify-review.test
 *
 * Task 1687: a passing verify.md waits at `in_progress` while it is reviewed.
 * The item loop must not dispatch the verifier again then: it waits while the
 * review is pending and gives the item back while a hold waits on a person.
 * An ordinary `in_progress` (nothing under review) still dispatches.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';
import type { QueueItem } from './workflow-queue';

const noop = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
mock.module('../../config/logger', () => ({ createLogger: () => noop, logger: noop }));

let statuses: Array<string | null> = [];
mock.module('../task/task-resolver', () => ({
  resolveTaskWorkflowState: async () => {
    const s = statuses.shift();
    return s === undefined
      ? null
      : { id: 1, status: 'in-progress', workflowStatus: s, workflowMode: null, parentId: null };
  },
  taskRowConfirmedAbsent: async () => false,
}));
mock.module('./workflow-runner-item-claim', () => ({
  claimOf: (i: { startedAt?: Date | null }) => ({ itemId: 1, claimedAt: i.startedAt ?? null }),
  claimAdvance: async (o: unknown) => o,
  handOffAfterAdvance: async () => false,
  isClaimStillOwned: async () => true,
  runIfOwned: async () => ({ ran: true }),
}));
mock.module('./workflow-runner-item-helpers', () => ({
  resolveMaxIterations: () => 5,
  resolvePhaseTimeoutMs: async () => 1_000,
  raceWorkflowAdvance: async () => ({ success: true, status: 'in_progress' }),
  waitBeforeNextPhase: async () => {},
  propagateSubtaskCompletion: () => {},
  notifyParentOnSubtaskFailure: async () => {},
}));
// The dispatch itself: counted, and returning null ends the loop right after.
const startPhaseUnlessHalted = mock(async () => null);
mock.module('./workflow-runner-halt-guard', () => ({ startPhaseUnlessHalted }));
mock.module('./workflow-runner-queue-guard', () => ({ guardQueueWrites: (q: unknown) => q }));
mock.module('./workflow-runner-plan-approval', () => ({ settlePlanCreated: async () => 'break' }));
mock.module('./workflow-runner-hold-result', () => ({
  settleHeldOrFailedAdvance: async () => true,
}));
mock.module('./auto-run/ci-wait/ci-repair-handoff', () => ({
  finishRepairImplementation: async () => false,
}));
mock.module('./workflow-runner-item-verify', () => ({ settleVerifyDone: async () => 'break' }));
const deferVerifyItem = mock(async (_q: unknown, _id: number, _why: string) => true);
mock.module('./workflow-runner-verify-settle', () => ({
  deferVerifyItem,
  VERIFY_SETTLE_HARD_CAP_MS: 1_000,
  waitForVerifyCompletion: async () => 'stuck',
}));

let gates: Array<'pending' | 'held' | null | Error> = [];
let pendingInMemory = false;
const order: string[] = [];
const waitForVerifyReviewSettled = mock(async () => {
  order.push('wait');
  return true;
});
mock.module('./verify-review-pending', () => ({
  VERIFY_REVIEW_STATUS: 'in_progress',
  readVerifyReviewGate: async () => {
    const g = gates.shift() ?? null;
    if (g instanceof Error) throw g;
    return g;
  },
  isVerifyReviewPending: () => pendingInMemory,
  waitForVerifyReviewSettled,
}));

const { runItemPhaseLoop } = await import('./workflow-runner-item-loop');

const broadcast = mock((_i: number, _t: number, _e: string, _p: string) => {});
const deps = {
  queue: { updateStatus: async () => ({}) },
  orchestrator: {},
  broadcastItemUpdate: broadcast,
  logPhaseTransition: async () => {},
} as unknown as Parameters<typeof runItemPhaseLoop>[0];
const item = { id: 9, taskId: 1, startedAt: new Date() } as unknown as QueueItem;

async function run() {
  await runItemPhaseLoop(deps, item, { currentPhase: 'draft' } as never, new AbortController());
}

beforeEach(() => {
  statuses = [];
  gates = [];
  pendingInMemory = false;
  order.length = 0;
  startPhaseUnlessHalted.mockClear();
  startPhaseUnlessHalted.mockImplementation(async () => {
    order.push('dispatch');
    return null;
  });
  deferVerifyItem.mockClear();
  broadcast.mockClear();
  waitForVerifyReviewSettled.mockClear();
});

describe('runItemPhaseLoop at in_progress (task 1687)', () => {
  test('pending: waits for the review instead of dispatching, then reads the status again', async () => {
    statuses = ['in_progress', 'verify_done'];
    gates = ['pending'];
    await run();
    expect(waitForVerifyReviewSettled).toHaveBeenCalledTimes(1);
    expect(startPhaseUnlessHalted).not.toHaveBeenCalled();
  });

  test('pending then an ordinary in_progress (a bounce): dispatches only after the wait', async () => {
    statuses = ['in_progress', 'in_progress'];
    gates = ['pending', null];
    await run();
    expect(order).toEqual(['wait', 'dispatch']);
  });

  test('held: gives the item back as awaiting review and never dispatches', async () => {
    statuses = ['in_progress'];
    gates = ['held'];
    await run();
    expect(deferVerifyItem).toHaveBeenCalledTimes(1);
    expect(deferVerifyItem.mock.calls[0][2]).toBe('review_hold');
    expect(startPhaseUnlessHalted).not.toHaveBeenCalled();
    expect(broadcast.mock.calls[0][2]).toBe('workflow_completed');
  });

  test('held but the item write was skipped: no broadcast, still no dispatch', async () => {
    statuses = ['in_progress'];
    gates = ['held'];
    deferVerifyItem.mockImplementationOnce(async () => false);
    await run();
    expect(broadcast).not.toHaveBeenCalled();
    expect(startPhaseUnlessHalted).not.toHaveBeenCalled();
  });

  test('nothing under review: in_progress dispatches as before', async () => {
    statuses = ['in_progress'];
    gates = [null];
    await run();
    expect(startPhaseUnlessHalted).toHaveBeenCalledTimes(1);
    expect(waitForVerifyReviewSettled).not.toHaveBeenCalled();
  });

  test('an unreadable gate falls through to the dispatch (the halt guard still applies)', async () => {
    statuses = ['in_progress'];
    gates = [new Error('db down')];
    await run();
    expect(startPhaseUnlessHalted).toHaveBeenCalledTimes(1);
  });

  test('an unreadable gate while a review is pending in memory: waits, never dispatches', async () => {
    statuses = ['in_progress', 'verify_done'];
    gates = [new Error('db down')];
    pendingInMemory = true;
    await run();
    expect(waitForVerifyReviewSettled).toHaveBeenCalledTimes(1);
    expect(startPhaseUnlessHalted).not.toHaveBeenCalled();
  });

  test('other statuses never consult the review gate', async () => {
    statuses = ['plan_approved'];
    gates = ['held'];
    await run();
    expect(deferVerifyItem).not.toHaveBeenCalled();
    expect(startPhaseUnlessHalted).toHaveBeenCalledTimes(1);
  });
});
