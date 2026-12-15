/**
 * save-file-setup.test-helpers
 *
 * Per-test reset of the shared handleSaveFile mocks and small request helpers.
 * Each test file registers the reset itself: this module is evaluated only once
 * per process, so a top-level `beforeEach` here would cover a single file.
 */
const {
  state,
  warnCalls,
  errorCalls,
  mockFindUnique,
  mockUpdate,
  mockUpdateMany,
  mockExecutionUpdateMany,
  mockFindFirst,
  mockWorkflowTransitionFindFirst,
  mockTransitionCreate,
  mockTransitionUpdate,
} = await import('./save-file-core-mocks.test-helpers');
const {
  mockResolveWorkflowDir,
  mockCheckInvariants,
  mockPerformAutoCommitAndPR,
  mockAttemptVerifyRepair,
  mockApplyPhaseCriticGate,
  mockReviewDiffAdversarially,
  mockValidateVerify,
  mockRecordTransition,
  mockTryRecover,
  mockNotifyRecoveryBlocked,
  mockWriteBlockedStatusDurable,
} = await import('./save-file-service-mocks.test-helpers');

/** Fresh Elysia-like `set` object for a handler call. */
export const makeSet = () => ({ status: 200 as number });

/** Restores every shared mock to its default behaviour. */
export function resetSaveFileMocks(): void {
  mockResolveWorkflowDir.mockReset();
  mockCheckInvariants.mockReset();
  mockUpdate.mockReset();
  mockFindUnique.mockReset();
  mockFindFirst.mockReset();
  mockPerformAutoCommitAndPR.mockReset();
  mockAttemptVerifyRepair.mockReset();
  mockApplyPhaseCriticGate.mockReset();
  mockReviewDiffAdversarially.mockReset();
  mockUpdateMany.mockReset();
  mockExecutionUpdateMany.mockClear();
  state.completionExecutionId = null;
  warnCalls.length = 0;
  errorCalls.length = 0;
  state.assertReviewedTaskCurrentHeldReason = null;
  mockUpdate.mockResolvedValue({});
  mockUpdateMany.mockResolvedValue({ count: 1 });
  mockCheckInvariants.mockResolvedValue([]);
  mockPerformAutoCommitAndPR.mockResolvedValue({});
  mockAttemptVerifyRepair.mockResolvedValue({ bounced: false });
  mockApplyPhaseCriticGate.mockResolvedValue({ bounced: false });
  mockReviewDiffAdversarially.mockResolvedValue(null);
  // NOTE: mockReset() removes the original factory, so restore the default return.
  // The verify path calls prisma.task.findUnique() to detect conflict-resolution tasks;
  // returning null means "not a conflict task" — the normal code path continues.
  mockFindUnique.mockResolvedValue(null);
  mockFindFirst.mockResolvedValue(null);
  mockWorkflowTransitionFindFirst.mockReset();
  mockWorkflowTransitionFindFirst.mockResolvedValue(null);
  state.existingResearchContent = null;
  mockValidateVerify.mockReset();
  mockValidateVerify.mockReturnValue({ ok: true, missingSections: [], severity: 0, summary: 'ok' });
  mockRecordTransition.mockClear();
  mockTransitionCreate.mockClear();
  mockTransitionUpdate.mockClear();
  mockTryRecover.mockReset();
  mockTryRecover.mockResolvedValue({ recovered: false, reason: 'no_offending_files' });
  mockNotifyRecoveryBlocked.mockClear();
  mockWriteBlockedStatusDurable.mockClear();
  mockWriteBlockedStatusDurable.mockResolvedValue(true);
}
