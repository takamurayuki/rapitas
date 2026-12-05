/**
 * workflow-cli-executor.verify.test
 *
 * executeCLIAgent's verify-phase completion gating: hard validation failures
 * block (durable write + transition), the completion gate refuses to
 * complete a task with no real diff and no explicit justification, and
 * completion always requires a confirmed PR — with the "no diff, already
 * implemented" exception that completes WITHOUT a PR when gh reports nothing
 * to land. Worktree resolution and non-verify output handling are covered in
 * the sibling split files.
 */
import { beforeEach, describe, expect, test } from 'bun:test';
import {
  hasFreshVerifyRejectionImpl,
  attemptVerifyRepairImpl,
  mockHasFreshVerifyRejection,
  mockAttemptVerifyRepair,
  run,
  taskUpdateCalls,
  durableReason,
  recordedCauses,
} from './workflow-cli-executor.verify.fixture';
import { wf, spies, resetWfMockState } from '../../tests/helpers/workflow-cli-executor-mock-state';

describe('executeCLIAgent — verify phase', () => {
  beforeEach(() => {
    resetWfMockState();
    wf.readWorkflowFileImpl = async () => '# Verify\nAll checks passed.';
    wf.taskWorkflowState = { ...wf.taskWorkflowState!, workflowStatus: 'in_progress' };
    hasFreshVerifyRejectionImpl.current = async () => false;
    attemptVerifyRepairImpl.current = async () => ({ bounced: false });
    mockHasFreshVerifyRejection.mockClear();
    mockAttemptVerifyRepair.mockClear();
  });

  test('already completed by the HTTP handler — never re-touched', async () => {
    wf.taskWorkflowState = { ...wf.taskWorkflowState!, workflowStatus: 'completed' };

    const result = await run();

    expect(result.status).toBe('completed');
    expect(spies.evaluateCompletionGate).not.toHaveBeenCalled();
    expect(spies.taskUpdate).not.toHaveBeenCalled();
    expect(spies.executeTask.mock.calls[0][1]).toEqual(
      expect.objectContaining({ investigationMode: false, investigationOutputType: 'verify' }),
    );
  });

  test('hard validation failure blocks durably instead of completing', async () => {
    wf.validateVerify = {
      ok: false,
      missingSections: ['テスト結果'],
      severity: 90,
      summary: 'missing sections',
    };

    const result = await run();

    expect(result.status).toBe('in_progress');
    expect(spies.writeBlockedStatusDurable).toHaveBeenCalledTimes(1);
    // The row is written with the hold; nothing is recorded separately.
    expect(durableReason()).toMatchObject({
      cause: 'verify_validation_failed',
      reason: 'missing sections',
      sessionId: 100,
    });
    expect(recordedCauses()).toHaveLength(0);
    expect(spies.evaluateCompletionGate).not.toHaveBeenCalled();
  });

  // task 705: the CLI/orchestrator-driven epilogue must give hardFail the same
  // self-repair chance as the HTTP save path (status-transition.ts) instead of
  // blocking directly — the original task #684 defect.
  test('hard validation failure with repair budget available bounces to the implementer instead of blocking', async () => {
    wf.validateVerify = {
      ok: false,
      missingSections: ['テスト結果'],
      severity: 90,
      summary: 'missing sections',
    };
    attemptVerifyRepairImpl.current = async () => ({
      bounced: true,
      newStatus: 'plan_approved',
      attempt: 1,
    });

    const result = await run();

    expect(mockAttemptVerifyRepair).toHaveBeenCalledTimes(1);
    expect(result.status).toBe('plan_approved');
    expect(spies.writeBlockedStatusDurable).not.toHaveBeenCalled();
    expect(recordedCauses()).not.toContain('verify_validation_failed');
  });

  test('hard validation failure with a stale repair verdict neither bounces nor blocks', async () => {
    wf.validateVerify = {
      ok: false,
      missingSections: ['テスト結果'],
      severity: 90,
      summary: 'missing sections',
    };
    attemptVerifyRepairImpl.current = async () => ({ bounced: false, stale: true });

    const result = await run();

    expect(result.status).toBe('in_progress');
    expect(spies.writeBlockedStatusDurable).not.toHaveBeenCalled();
    expect(recordedCauses()).not.toContain('verify_validation_failed');
  });

  test('hard validation failure with repair budget exhausted still blocks and records verify_validation_failed', async () => {
    wf.validateVerify = {
      ok: false,
      missingSections: ['テスト結果'],
      severity: 90,
      summary: 'missing sections',
    };
    attemptVerifyRepairImpl.current = async () => ({ bounced: false });

    const result = await run();

    expect(result.status).toBe('in_progress');
    expect(spies.writeBlockedStatusDurable).toHaveBeenCalledTimes(1);
    expect(durableReason().cause).toBe('verify_validation_failed');
  });

  test('hard validation failure cut off for non-convergence blocks WITHOUT double-recording verify_validation_failed', async () => {
    wf.validateVerify = {
      ok: false,
      missingSections: ['テスト結果'],
      severity: 90,
      summary: 'missing sections',
    };
    attemptVerifyRepairImpl.current = async () => ({ bounced: false, cutoffRecorded: true });

    const result = await run();

    expect(result.status).toBe('in_progress');
    // Still blocks durably (task must stop), but does not also record
    // verify_validation_failed — attemptVerifyRepair already recorded its own
    // verify_repair_non_convergence transition for this rejection.
    expect(spies.writeBlockedStatusDurable).toHaveBeenCalledTimes(1);
    expect(recordedCauses()).not.toContain('verify_validation_failed');
  });

  test('a soft validation miss (low severity) still proceeds to the completion gate', async () => {
    wf.validateVerify = {
      ok: false,
      missingSections: ['minor'],
      severity: 20,
      summary: 'minor miss',
    };

    await run();

    expect(spies.evaluateCompletionGate).toHaveBeenCalledTimes(1);
  });

  test('no code changes and no justification blocks instead of completing', async () => {
    wf.evaluateCompletionGateImpl = async () => ({
      allow: false,
      reason: 'no_diff_no_justification',
    });

    const result = await run();

    expect(result.status).toBe('in_progress');
    const blocked = taskUpdateCalls().find((c) => c.data.status === 'blocked');
    expect(blocked).toBeDefined();
    expect(recordedCauses()).toEqual(['verify_no_changes']);
    expect(spies.performAutoCommitAndPR).not.toHaveBeenCalled();
  });

  test('holds (does not complete) when a PR is already linked, under staged completion', async () => {
    // task 948: staged completion defaults to ON, so an already-linked PR no
    // longer completes the task on the spot — it defers to the CI-green
    // check (isAwaitingStagedPrCompletion), same as a freshly-created PR
    // would. Pre-948 this test asserted immediate completion; that behaviour
    // is exactly what task 873/948 removed.
    wf.linkedPrRow = { id: 7 };

    const result = await run();

    expect(result.status).toBe('in_progress');
    // The commit/PR flow still runs so this round's commits reach the linked
    // PR (trendline task 514's repair commit never did); it does not complete.
    expect(spies.performAutoCommitAndPR).toHaveBeenCalledTimes(1);
    expect(spies.completeReviewedTask).not.toHaveBeenCalled();
  });

  test('completes after a successful auto-commit + PR when none existed yet', async () => {
    wf.performAutoCommitAndPRImpl = async () => ({
      requested: { autoCommit: true, autoCreatePR: true, autoMergePR: false },
      autoPRResult: { success: true, prUrl: 'https://x/1', prNumber: 1 },
    });

    const result = await run();

    expect(spies.performAutoCommitAndPR).toHaveBeenCalledTimes(1);
    expect(result.status).toBe('completed');
    expect(spies.completeReviewedTask).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ cause: 'verify_passed' }),
    );
  });

  test('completes without a PR when auto-commit/PR was not requested at all', async () => {
    wf.performAutoCommitAndPRImpl = async () => ({
      requested: { autoCommit: false, autoCreatePR: false, autoMergePR: false },
    });

    const result = await run();

    expect(result.status).toBe('completed');
  });

  test('"no commits between" PR failure completes WITHOUT a PR (already-implemented no-op)', async () => {
    wf.performAutoCommitAndPRImpl = async () => ({
      requested: { autoCommit: true, autoCreatePR: true, autoMergePR: false },
      autoPRResult: { success: false, error: 'No commits between main and feature/x' },
    });

    const result = await run();

    expect(result.status).toBe('completed');
    expect(spies.taskUpdate).not.toHaveBeenCalled();
    expect(spies.completeReviewedTask).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ cause: 'verify_no_change_confirmed' }),
    );
  });

  test('a genuine PR-creation failure blocks — completion always requires a PR', async () => {
    wf.performAutoCommitAndPRImpl = async () => ({
      requested: { autoCommit: true, autoCreatePR: true, autoMergePR: false },
      autoPRResult: { success: false, error: 'gh: permission denied' },
    });

    const result = await run();

    expect(result.status).toBe('in_progress');
    const blocked = taskUpdateCalls().find((c) => c.data.status === 'blocked');
    expect(blocked).toBeDefined();
    expect(recordedCauses()).toEqual(['verify_pr_not_created']);
    const row = (spies.recordTransition.mock.calls as unknown as Array<[{ metadata: string }]>)[0];
    expect(JSON.parse(row[0].metadata)).toMatchObject({
      reason: 'gh: permission denied',
      taskStatusTo: 'blocked',
    });
  });

  test('a throwing performAutoCommitAndPR is treated as PR-not-created (blocked), not a crash', async () => {
    wf.performAutoCommitAndPRImpl = async () => {
      throw new Error('unexpected auto-commit crash');
    };

    const result = await run();

    expect(result.status).toBe('in_progress');
    expect(recordedCauses()).toContain('verify_pr_not_created');
  });
});
