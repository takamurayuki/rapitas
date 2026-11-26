/**
 * workflow-runner-verify-settle.test
 *
 * Task 772: a fresh verify-phase rejection (adversarial-review FAIL, bounce,
 * non-convergence cutoff, failed PR creation) must veto the landed-artifact
 * force-completion inside waitForVerifyCompletion — a PR merely existing on
 * record must not overrule a jury verdict recorded moments earlier (task 755:
 * jury FAIL immediately followed by settle force-completing from PR #537).
 * Exercises the guard from both call sites: the task-not-found branch and the
 * grace-window-exceeded branch.
 */
import { describe, test, expect, mock, beforeEach } from 'bun:test';
import type { TaskWorkflowState } from '../task/task-resolver';
import { getEventListeners } from 'node:events';

process.env.RAPITAS_VERIFY_SETTLE_MS = '50';
process.env.RAPITAS_VERIFY_SETTLE_CAP_MS = '50';

let resolveWorkflowStateSequence: (TaskWorkflowState | null)[] = [];
let resolveWorkflowStateCallIndex = 0;
const resolveTaskWorkflowStateMock = mock((): Promise<TaskWorkflowState | null> => {
  const idx = Math.min(resolveWorkflowStateCallIndex, resolveWorkflowStateSequence.length - 1);
  resolveWorkflowStateCallIndex++;
  return Promise.resolve(idx >= 0 ? resolveWorkflowStateSequence[idx] : null);
});

// The settle wait also asks whether the verifier is still running (task 1547);
// these cases have no live verifier, and the real lookup would reach the DB.
mock.module('./verify-settle-live-verifier', () => ({ isVerifierStillRunning: async () => false }));
mock.module('../task/task-resolver', () => ({
  resolveTaskWorkflowState: resolveTaskWorkflowStateMock,
}));

const hasFreshVerifyRejectionMock = mock(
  (_taskId: number): Promise<boolean> => Promise.resolve(false),
);
mock.module('./verify-self-repair', () => ({
  hasFreshVerifyRejection: hasFreshVerifyRejectionMock,
}));

const recoverFromLandedArtifactMock = mock(
  (_taskId: number): Promise<boolean> => Promise.resolve(true),
);
const pendingMergeMock = mock(async () => false);
const conflictPendingMock = mock(async () => false);
mock.module('./verify-settle-artifact-recovery', () => ({
  recoverFromLandedArtifact: recoverFromLandedArtifactMock,
  isAwaitingRequiredMerge: pendingMergeMock,
  hasConflictResolutionPending: conflictPendingMock,
}));

const { waitForVerifyCompletion } = await import('./workflow-runner-verify-settle');

function state(overrides: Partial<TaskWorkflowState>): TaskWorkflowState {
  return {
    id: 1,
    status: 'in-progress',
    workflowStatus: 'verify_done',
    workflowMode: null,
    parentId: null,
    ...overrides,
  };
}

describe('waitForVerifyCompletion — fresh-rejection guard on landed-artifact completion', () => {
  test('releases abort listeners after ordinary polling completes', async () => {
    resolveWorkflowStateSequence = [
      state({}),
      state({ status: 'done', workflowStatus: 'completed' }),
    ];
    const controller = new AbortController();
    expect(await waitForVerifyCompletion(1, controller.signal)).toBe('completed');
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
  }, 10000);
  // Task 1554 (2026-11-26): task 1530 held theme 49's slot for 13+ minutes
  // after PR #1746 while CI ran. A required merge now hands the item back
  // after the grace window instead of waiting up to 90 minutes.
  test('CI 待ち（必須マージ待ち）は猶予後に awaiting_ci を返して枠を手放す', async () => {
    resolveWorkflowStateSequence = [state({}), state({}), state({})];
    pendingMergeMock.mockResolvedValue(true);
    expect(await waitForVerifyCompletion(1, new AbortController().signal)).toBe('awaiting_ci');
    expect(pendingMergeMock).toHaveBeenCalled();
    expect(recoverFromLandedArtifactMock).not.toHaveBeenCalled();
  }, 10000);
  test('猶予内に完了すれば CI 待ちにせず completed を返す', async () => {
    resolveWorkflowStateSequence = [
      state({}),
      state({ status: 'done', workflowStatus: 'completed' }),
    ];
    pendingMergeMock.mockResolvedValue(true);
    expect(await waitForVerifyCompletion(1, new AbortController().signal)).toBe('completed');
  }, 10000);
  // task 1053 (2026-09-25): PR #813 DIRTY, resolver #1078 filed, the runner
  // kept holding the theme's slot for the merge the resolver could not reach.
  test('競合解消タスクが起票済みなら merge 待ちを続けず deferred でスロットを返す', async () => {
    resolveWorkflowStateSequence = [state({}), state({}), state({})];
    pendingMergeMock.mockResolvedValue(true);
    conflictPendingMock.mockResolvedValue(true);
    expect(await waitForVerifyCompletion(1, new AbortController().signal)).toBe('deferred');
    expect(recoverFromLandedArtifactMock).not.toHaveBeenCalled();
  }, 10000);

  beforeEach(() => {
    pendingMergeMock.mockReset().mockResolvedValue(false);
    conflictPendingMock.mockReset().mockResolvedValue(false);
    resolveTaskWorkflowStateMock.mockClear();
    hasFreshVerifyRejectionMock.mockClear();
    recoverFromLandedArtifactMock.mockClear();
    hasFreshVerifyRejectionMock.mockImplementation(() => Promise.resolve(false));
    recoverFromLandedArtifactMock.mockImplementation(() => Promise.resolve(true));
    resolveWorkflowStateSequence = [];
    resolveWorkflowStateCallIndex = 0;
  });

  test('フレッシュな拒否がある間はPRが実在しても強制完了をスキップする（stuck）', async () => {
    resolveWorkflowStateSequence = [null];
    hasFreshVerifyRejectionMock.mockImplementation(() => Promise.resolve(true));

    const result = await waitForVerifyCompletion(1, new AbortController().signal);

    expect(result).toBe('stuck');
    expect(hasFreshVerifyRejectionMock).toHaveBeenCalledWith(1);
    expect(recoverFromLandedArtifactMock).not.toHaveBeenCalled();
  });

  test('フレッシュな拒否がなければPR実在で従来どおり完了する（回帰防止）', async () => {
    resolveWorkflowStateSequence = [null];
    hasFreshVerifyRejectionMock.mockImplementation(() => Promise.resolve(false));
    recoverFromLandedArtifactMock.mockImplementation(() => Promise.resolve(true));

    const result = await waitForVerifyCompletion(1, new AbortController().signal);

    expect(result).toBe('completed');
    expect(recoverFromLandedArtifactMock).toHaveBeenCalledWith(1);
  });

  test('猶予窓超過時もフレッシュな拒否があれば強制完了をスキップする（stuck）', async () => {
    resolveWorkflowStateSequence = [state({ workflowStatus: 'verify_done' })];
    hasFreshVerifyRejectionMock.mockImplementation(() => Promise.resolve(true));
    recoverFromLandedArtifactMock.mockImplementation(() => Promise.resolve(true));

    const result = await waitForVerifyCompletion(1, new AbortController().signal);

    expect(result).toBe('stuck');
    expect(recoverFromLandedArtifactMock).not.toHaveBeenCalled();
  }, 8000);
});
