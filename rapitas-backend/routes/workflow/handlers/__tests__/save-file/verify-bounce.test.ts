/**
 * save-file verify-bounce.test
 *
 * Transition recording when validateVerify rejects verify.md and the repair
 * loop bounces, exhausts its budget, or cuts off for non-convergence.
 */
import { describe, expect, test, beforeEach } from 'bun:test';

const {
  mockFindMany,
  mockUpdate,
  mockWorkflowTransitionFindFirst,
  mockTransitionCreate,
  mockTransitionUpdate,
} = await import('./save-file-core-mocks.test-helpers');
const {
  mockResolveWorkflowDir,
  mockCheckInvariants,
  mockValidateVerify,
  mockAttemptVerifyRepair,
  mockRecordTransition,
} = await import('./save-file-service-mocks.test-helpers');
const { resetSaveFileMocks, makeSet } = await import('./save-file-setup.test-helpers');
const { handleSaveFile } = await import('../../workflow-handlers-files');

beforeEach(resetSaveFileMocks);

// -------------------------------------------------------------------------
// Regression (task 415 live incident): validateVerify() failing (self-contradicting
// verify.md) triggers attemptVerifyRepair() near the TOP of the verify handling —
// a separate call site from the auto-commit pipeline's own verificationBlocked
// gate above. Before the fix, the generic `if (newStatus)` block below ALSO ran
// for this bounce, recording a SECOND `file_saved:verify` transition milliseconds
// after the real `verify_repair` one. That redundant transition became the
// "most recent" row, so verify-self-repair.hasFreshVerifyRejection() (which only
// looks at the single latest transition) no longer recognized the bounce as
// fresh — letting the CLI executor's completion epilogue redundantly re-validate
// and hard-block the task, which a downstream watchdog then reset all the way to
// `draft`, discarding the research/plan/implementation already done.
describe('handleSaveFile — validateVerify 失敗によるバウンスは冗長な file_saved 遷移を記録しないこと', () => {
  test('repair バウンス時、generic な transition/task.update を再実行しないこと', async () => {
    mockResolveWorkflowDir.mockResolvedValueOnce({
      task: { workflowStatus: 'in_progress', id: 1 },
      dir: '/fake/dir/1',
      categoryId: null,
      themeId: null,
    });
    mockFindMany.mockResolvedValueOnce([]);
    mockCheckInvariants.mockResolvedValueOnce([]);
    mockValidateVerify.mockReturnValueOnce({
      ok: false,
      missingSections: [],
      severity: 80,
      summary:
        'verify.md self-contradicts: claims all tests pass while body contains failure signals',
    });
    mockAttemptVerifyRepair.mockResolvedValueOnce({
      bounced: true,
      newStatus: 'plan_approved',
      attempt: 1,
    });

    const result = await handleSaveFile({
      params: { taskId: '1', fileType: 'verify' },
      body: 'verify content',
      set: makeSet(),
    });

    expect(mockAttemptVerifyRepair).toHaveBeenCalledTimes(1);
    // Response still reports the real (bounced-to) status...
    expect((result as { workflowStatus?: string }).workflowStatus).toBe('plan_approved');
    // ...but the handler must not ALSO record its own generic transition/update —
    // attemptVerifyRepair() (mocked here) already owns that for this bounce.
    expect(mockRecordTransition).not.toHaveBeenCalled();
  });

  // task 705: budget-exhausted (not the non-convergence cutoff) must still
  // record verify_validation_failed exactly as before — only the cutoff case
  // (below) is exempted.
  test('repair 予算枯渇時（非収束カットオフではない）は従来どおり verify_validation_failed を1件記録すること', async () => {
    mockResolveWorkflowDir.mockResolvedValueOnce({
      task: { workflowStatus: 'in_progress', id: 1 },
      dir: '/fake/dir/1',
      categoryId: null,
      themeId: null,
    });
    mockFindMany.mockResolvedValueOnce([]);
    mockCheckInvariants.mockResolvedValueOnce([]);
    mockValidateVerify.mockReturnValueOnce({
      ok: false,
      missingSections: [],
      severity: 80,
      summary: 'verify.md self-contradicts',
    });
    mockAttemptVerifyRepair.mockResolvedValueOnce({ bounced: false });

    await handleSaveFile({
      params: { taskId: '1', fileType: 'verify' },
      body: 'verify content',
      set: makeSet(),
    });

    // Exactly one row, written with the hold (not by a second recorder call).
    expect(mockRecordTransition).not.toHaveBeenCalled();
    expect(mockTransitionCreate).toHaveBeenCalledTimes(1);
    expect(mockTransitionCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        cause: 'verify_validation_failed',
        metadata: expect.stringContaining('"taskStatusTo":"blocked"'),
      }),
    });
  });

  // Regression (task 674, independently converged on by task 705 during
  // merge): the non-convergence cutoff inside attemptVerifyRepair already
  // records its OWN `verify_repair_non_convergence` transition. Before this
  // fix the caller could not see that and unconditionally recorded a SECOND
  // `verify_validation_failed` transition milliseconds later for the exact
  // same rejection — two rows for one event, tripping the repeat-loop
  // detector. wasNonConvergenceCutoffJustRecorded() (file-save/shared.ts)
  // detects this by reading the latest WorkflowTransition row instead of a
  // flag on attemptVerifyRepair's return value.
  test('直近のWorkflowTransitionが非収束カットオフなら、冗長な recordTransition を実行しないこと', async () => {
    mockResolveWorkflowDir.mockResolvedValueOnce({
      task: { workflowStatus: 'in_progress', id: 1 },
      dir: '/fake/dir/1',
      categoryId: null,
      themeId: null,
    });
    mockFindMany.mockResolvedValueOnce([]);
    mockCheckInvariants.mockResolvedValueOnce([]);
    mockValidateVerify.mockReturnValueOnce({
      ok: false,
      missingSections: [],
      severity: 80,
      summary: '受入基準1が複数回の差し戻しで一度も対応されていない',
    });
    // The history-based completion rescue is gone. The latest-row lookup is
    // wasNonConvergenceCutoffJustRecorded reading the row attemptVerifyRepair
    // (mocked below) just recorded.
    // The latest row stays the cutoff row for every read, as in the real table.
    mockWorkflowTransitionFindFirst.mockResolvedValue({
      id: 7,
      cause: 'verify_repair_non_convergence',
      createdAt: new Date(),
      metadata: '{}',
    });
    mockAttemptVerifyRepair.mockResolvedValueOnce({ bounced: false });

    await handleSaveFile({
      params: { taskId: '1', fileType: 'verify' },
      body: 'verify content',
      set: makeSet(),
    });

    // Blocking side effects still happen...
    expect(mockUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 1, updatedAt: new Date(0) },
        data: expect.objectContaining({ status: 'blocked' }),
      }),
    );
    // ...but the duplicate transition for the same rejection must not be recorded.
    expect(mockRecordTransition).not.toHaveBeenCalled();
    // ...the cutoff row is completed with the hold instead of a second row.
    expect(mockTransitionCreate).not.toHaveBeenCalled();
    expect(mockTransitionUpdate).toHaveBeenCalledTimes(1);
    expect(mockTransitionUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 7 },
        data: { metadata: expect.stringContaining('"taskStatusTo":"blocked"') },
      }),
    );
  });
});
