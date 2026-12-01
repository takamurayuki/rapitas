/**
 * status-transition.verify-review.test
 *
 * Task 1687: a passing verify.md no longer advances to verify_done at save.
 * The save checks the receipt (assertReviewedTaskCurrent), enters the review
 * with a CAS to in_progress and pins the receipt to the version it wrote; a
 * stop or a changed task refuses the save. Moved out of status-transition.test.ts
 * (same doubles) for the file-size limit.
 */
import { describe, expect, test, mock, beforeEach } from 'bun:test';

mock.module('../../../../config/logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }),
}));

const mockTaskUpdate = mock(() => Promise.resolve({})) as any;
// Task 1687: a passing verify.md enters the review with a CAS to in_progress.
const mockTaskUpdateMany = mock(async (_a: unknown) => ({ count: 1 }));
const mockWorkflowTransitionFindFirst = mock(() => Promise.resolve(null)) as any;
const mockPrisma = {
  task: {
    update: mockTaskUpdate,
    updateMany: mockTaskUpdateMany,
    findUnique: mock(() =>
      Promise.resolve({ githubPrId: null as number | null, updatedAt: new Date(0) }),
    ),
  },
  workflowTransition: { findFirst: mockWorkflowTransitionFindFirst },
};
mock.module('../../../../config', () => ({ prisma: mockPrisma }));

mock.module('../../../../services/workflow/completion-gate', () => ({
  researchConcludesNoChange: () => false,
}));

const transitionCalls: Array<{ cause: string }> = [];
const mockRecordTransition = mock((args: { cause: string }) => {
  transitionCalls.push(args);
  return Promise.resolve();
}) as any;
mock.module('../../../../services/workflow/transition-recorder', () => ({
  recordTransition: mockRecordTransition,
}));

mock.module('../../../../services/workflow/workflow-invariants', () => ({
  checkWorkflowInvariants: mock(() => Promise.resolve([])),
}));

const mockMarkLatestExecutionFailed = mock(() => Promise.resolve()) as any;
// The DB-read guard is forced to `false` throughout — simulating the task 715
// recurrence where this guard alone failed to catch the duplicate — so every
// test here isolates whether `repair.cutoffRecorded` alone stops the record.
const mockWasNonConvergenceCutoffJustRecorded = mock(() => Promise.resolve(false)) as any;
mock.module('./shared', () => ({
  markLatestExecutionFailed: mockMarkLatestExecutionFailed,
  wasNonConvergenceCutoffJustRecorded: mockWasNonConvergenceCutoffJustRecorded,
}));

const mockValidateVerify = mock(() => ({
  ok: false,
  missingSections: [],
  severity: 80,
  summary: 'verify.md self-contradicts',
}));
mock.module('../../../../services/workflow/phase-output-validator', () => ({
  validateVerify: mockValidateVerify,
}));

const mockAttemptVerifyRepair = mock(() => Promise.resolve({ bounced: false })) as any;
const mockRequirementReplan = mock(
  async (): Promise<{
    committed: boolean;
    reason: string;
    completionReceipt?: { taskId: number; evaluatedUpdatedAt: Date };
  }> => ({ committed: false, reason: 'no_mismatch' }),
);
const advanceVerify = mock(async (_db: unknown, receipt: unknown) => receipt);
const assertVerify = mock(async (_db: unknown, _receipt: unknown) => {});
mock.module('../../../../services/workflow/requirement-replan-commit', () => ({
  advanceReviewedVerify: advanceVerify,
  assertReviewedTaskCurrent: assertVerify,
}));
mock.module('../../../../services/workflow/requirement-replan-service', () => ({
  attemptRequirementReplan: mockRequirementReplan,
}));
mock.module('../../../../services/workflow/verify-self-repair', () => ({
  attemptVerifyRepair: mockAttemptVerifyRepair,
}));

const { computeAndApplyStatusTransition } = await import('./status-transition');
const { RequirementReplanHeldError } = await import('../../../../middleware/error-handler');

function buildParams() {
  return {
    taskId: 715,
    fileType: 'verify' as const,
    currentStatus: 'in_progress',
    savedContent: 'verify body',
  };
}

describe('computeAndApplyStatusTransition — 非収束カットオフの二重記録防止', () => {
  beforeEach(() => {
    advanceVerify.mockReset().mockImplementation(async (_db, receipt) => receipt);
    assertVerify.mockReset().mockImplementation(async () => {});
    mockTaskUpdateMany.mockReset().mockResolvedValue({ count: 1 });
    mockRequirementReplan
      .mockReset()
      .mockResolvedValue({ committed: false, reason: 'no_mismatch' });
    mockValidateVerify.mockReset().mockReturnValue({
      ok: false,
      missingSections: [],
      severity: 80,
      summary: 'verify.md self-contradicts',
    });
    transitionCalls.length = 0;
    mockRecordTransition.mockClear();
    mockTaskUpdate.mockClear();
    mockPrisma.task.findUnique
      .mockReset()
      .mockResolvedValue({ githubPrId: null, updatedAt: new Date(0) });
    mockMarkLatestExecutionFailed.mockClear();
    mockWorkflowTransitionFindFirst.mockReset().mockResolvedValue(null);
    mockAttemptVerifyRepair.mockReset().mockResolvedValue({ bounced: false });
  });

  // Task 1687: the save no longer advances to verify_done — it enters the review
  // at in_progress and pins the receipt to the version it wrote.
  test('passing verify enters the review at in_progress and returns the renewed receipt', async () => {
    const receipt = { taskId: 715, evaluatedUpdatedAt: new Date(0) };
    mockRequirementReplan.mockResolvedValueOnce({
      committed: false,
      reason: 'no_mismatch',
      completionReceipt: receipt,
    });
    mockValidateVerify.mockReturnValueOnce({
      ok: true,
      severity: 0,
      summary: '',
      missingSections: [],
    });
    const result = await computeAndApplyStatusTransition(buildParams());
    // In memory "a passing verify.md under review"; the DB holds in_progress.
    expect(result.newStatus).toBe('verify_done');
    expect(assertVerify).toHaveBeenCalledWith(mockPrisma, receipt);
    expect(advanceVerify).not.toHaveBeenCalled();
    const cas = mockTaskUpdateMany.mock.calls[0][0] as {
      where: Record<string, unknown>;
      data: { workflowStatus: string; updatedAt: Date };
    };
    expect(cas.where).toEqual({
      id: 715,
      workflowStatus: 'in_progress',
      updatedAt: new Date(0),
      OR: [{ haltReason: null }, { haltReason: { not: 'awaiting_review_decision' } }],
    });
    expect(cas.data.workflowStatus).toBe('in_progress');
    expect(result.completionReceipt?.evaluatedUpdatedAt).toEqual(cas.data.updatedAt);
    expect(cas.data.updatedAt.getTime()).toBeGreaterThan(0);
    expect(mockTaskUpdate).not.toHaveBeenCalled();
    expect(transitionCalls.at(-1)).toMatchObject({
      cause: 'file_saved:verify',
      toStatus: 'in_progress',
      metadata: expect.objectContaining({ reviewPending: true }),
    });
  });

  test('a task changed since the review (CAS lost) refuses the save as stale_task', async () => {
    mockRequirementReplan.mockResolvedValueOnce({
      committed: false,
      reason: 'no_mismatch',
      completionReceipt: { taskId: 715, evaluatedUpdatedAt: new Date(0) },
    });
    mockValidateVerify.mockReturnValueOnce({
      ok: true,
      severity: 0,
      summary: '',
      missingSections: [],
    });
    mockTaskUpdateMany.mockResolvedValueOnce({ count: 0 });
    await expect(computeAndApplyStatusTransition(buildParams())).rejects.toBeInstanceOf(
      RequirementReplanHeldError,
    );
    expect(transitionCalls.some((t) => t.cause === 'file_saved:verify')).toBe(false);
  });

  test('a stop during verify save cannot fall back to an unchecked state update', async () => {
    mockRequirementReplan.mockResolvedValueOnce({
      committed: false,
      reason: 'no_mismatch',
      completionReceipt: { taskId: 715, evaluatedUpdatedAt: new Date(0) },
    });
    mockValidateVerify.mockReturnValueOnce({
      ok: true,
      severity: 0,
      summary: '',
      missingSections: [],
    });
    assertVerify.mockRejectedValueOnce(new Error('stop_not_resumed'));
    await expect(computeAndApplyStatusTransition(buildParams())).rejects.toThrow(
      'stop_not_resumed',
    );
    expect(mockTaskUpdate).not.toHaveBeenCalled();
    expect(mockTaskUpdateMany).not.toHaveBeenCalled();
  });
});
