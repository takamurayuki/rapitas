/**
 * save-file adversarial-review.test
 *
 * handleSaveFile behaviour on an adversarial diff-review FAIL: late verdicts
 * and exhausted repair budgets.
 */
import { describe, expect, test, beforeEach } from 'bun:test';

const {
  state,
  mockFindMany,
  mockFindUnique,
  mockUpdate,
  mockUpdateMany,
  mockExecutionUpdateMany,
  mockWorkflowTransitionFindFirst,
  mockTransitionCreate,
  mockTransitionUpdate,
} = await import('./save-file-core-mocks.test-helpers');
const {
  mockResolveWorkflowDir,
  mockCheckInvariants,
  mockReviewDiffAdversarially,
  mockAttemptVerifyRepair,
  mockRecordTransition,
  mockPerformAutoCommitAndPR,
} = await import('./save-file-service-mocks.test-helpers');
const { resetSaveFileMocks, makeSet } = await import('./save-file-setup.test-helpers');
const { handleSaveFile } = await import('../../workflow-handlers-files');

beforeEach(resetSaveFileMocks);

// -------------------------------------------------------------------------
describe('handleSaveFile — 敵対的差分レビューの遅延判定が完了済みタスクを巻き戻さないこと', () => {
  beforeEach(() => {
    mockResolveWorkflowDir.mockResolvedValueOnce({
      task: { workflowStatus: 'in_progress', id: 1 },
      dir: '/fake/dir/1',
      categoryId: null,
      themeId: null,
    });
    mockFindMany.mockResolvedValueOnce([]);
    mockCheckInvariants.mockResolvedValueOnce([]);
    mockFindUnique.mockResolvedValueOnce(null);
    mockFindUnique.mockResolvedValueOnce({ theme: null });
    mockReviewDiffAdversarially.mockResolvedValueOnce({
      verdict: 'fail',
      severity: 80,
      reasons: ['受入基準を満たしていません'],
    });
  });

  const saveVerify = async () =>
    (await handleSaveFile({
      params: { taskId: '1', fileType: 'verify' },
      body: 'verify content',
      set: makeSet(),
    })) as { workflowStatus?: string };

  test('修復が確定した戻り先を返し、HTTP は巻き戻しを再発行しない', async () => {
    mockAttemptVerifyRepair.mockResolvedValueOnce({ bounced: true, newStatus: 'research_done' });

    expect((await saveVerify()).workflowStatus).toBe('research_done');
    expect(mockAttemptVerifyRepair).toHaveBeenCalledTimes(1);
    expect(mockAttemptVerifyRepair).toHaveBeenCalledWith(
      1,
      'in_progress',
      expect.stringContaining('受入基準を満たしていません'),
      'verify content',
      expect.anything(),
    );
    expect(mockUpdateMany).toHaveBeenCalledTimes(1); // 保存時の in_progress CAS
    expect(mockUpdate).not.toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ workflowStatus: 'research_done' }),
      }),
    );
    expect(mockRecordTransition).not.toHaveBeenCalledWith(
      expect.objectContaining({ cause: 'verify_repair' }),
    );
    expect(mockExecutionUpdateMany).not.toHaveBeenCalled();
  });

  test('レビュー不合格でバウンスした場合も直前の実行を failed としてマークすること', async () => {
    state.completionExecutionId = 99;
    mockAttemptVerifyRepair.mockResolvedValueOnce({ bounced: true, newStatus: 'plan_approved' });

    expect((await saveVerify()).workflowStatus).toBe('plan_approved');
    expect(mockExecutionUpdateMany).toHaveBeenCalledTimes(1);
    expect(mockExecutionUpdateMany).toHaveBeenCalledWith({
      where: { id: 99, status: { in: ['running', 'completed'] } },
      data: {
        status: 'failed',
        errorMessage: expect.stringContaining('受入基準を満たしていません'),
        completedAt: expect.any(Date),
      },
    });
  });

  test('実行状態の書き込みが失敗しても確定した戻り先を返す', async () => {
    state.completionExecutionId = 99;
    mockAttemptVerifyRepair.mockResolvedValueOnce({ bounced: true, newStatus: 'plan_approved' });
    mockExecutionUpdateMany.mockRejectedValueOnce(new Error('DB 書き込み失敗'));

    expect((await saveVerify()).workflowStatus).toBe('plan_approved');
    expect(mockExecutionUpdateMany).toHaveBeenCalledTimes(1);
    expect(mockAttemptVerifyRepair).toHaveBeenCalledTimes(1);
    expect(mockPerformAutoCommitAndPR).not.toHaveBeenCalled();
  });

  test('レビュー完了時点でタスクが既に verify_done から進んでいれば巻き戻さず、実際の状態を返すこと', async () => {
    state.completionExecutionId = 99;
    mockFindUnique.mockResolvedValueOnce({ workflowStatus: 'completed' });
    mockAttemptVerifyRepair.mockResolvedValueOnce({ bounced: false, stale: true });

    expect((await saveVerify()).workflowStatus).toBe('completed');
    expect(mockAttemptVerifyRepair).toHaveBeenCalledTimes(1);
    expect(mockUpdateMany).toHaveBeenCalledTimes(1); // 保存時の in_progress CAS
    expect(mockUpdate).not.toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: 'blocked' }) }),
    );
    expect(mockExecutionUpdateMany).not.toHaveBeenCalled();
    expect(mockPerformAutoCommitAndPR).not.toHaveBeenCalled();
  });
});

// -------------------------------------------------------------------------
describe('handleSaveFile — adversarial review FAIL with repairs exhausted', () => {
  // Regression (task 504): repairs-exhausted only logged "task stays blocked"
  // and called markLatestExecutionFailed (which touches AgentExecution/
  // AgentSession, not Task) — task.status was never actually set to 'blocked',
  // leaving it however it already was (e.g. 'todo'), indistinguishable from a
  // never-started task despite workflowStatus sitting at 'verify_done'.
  test('sets task.status to blocked when the repair budget is exhausted', async () => {
    mockResolveWorkflowDir.mockResolvedValueOnce({
      task: { workflowStatus: 'in_progress', id: 1 },
      dir: '/fake/dir/1',
      categoryId: null,
      themeId: null,
    });
    mockFindMany.mockResolvedValueOnce([]);
    mockCheckInvariants.mockResolvedValueOnce([]);
    // 1st findUnique = conflict-task check; 2nd = resolvePreferredBaseBranch's
    // theme lookup; 3rd = the CAS live-status check.
    mockFindUnique.mockResolvedValueOnce(null);
    mockFindUnique.mockResolvedValueOnce({ theme: null });
    mockFindUnique.mockResolvedValueOnce({ workflowStatus: 'in_progress' });
    mockReviewDiffAdversarially.mockResolvedValueOnce({
      verdict: 'fail',
      severity: 92,
      reasons: ['実装が空'],
    });
    mockAttemptVerifyRepair.mockResolvedValueOnce({ bounced: false });

    await handleSaveFile({
      params: { taskId: '1', fileType: 'verify' },
      body: 'verify content',
      set: makeSet(),
    });

    expect(mockUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 1, updatedAt: new Date(0) },
        data: expect.objectContaining({ status: 'blocked' }),
      }),
    );
    expect(mockTransitionCreate).toHaveBeenCalledTimes(1);
    expect(mockTransitionCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        cause: 'adversarial_review_failed',
        metadata: expect.stringContaining('"taskStatusTo":"blocked"'),
      }),
    });
  });

  // Regression (task 674): matches the timeline observed on task 674 —
  // verify_repair_non_convergence and adversarial_review_failed recorded 43ms
  // apart for the SAME cutoff. attemptVerifyRepair() already recorded the
  // former; this handler must not ALSO record the latter.
  // wasNonConvergenceCutoffJustRecorded() (file-save/shared.ts) detects this by
  // reading the latest WorkflowTransition row instead of a flag on
  // attemptVerifyRepair's return value (verify-self-repair.ts is a tamper-gate
  // protected path — see task 704's second implementation pass).
  test('直近のWorkflowTransitionが非収束カットオフなら、冗長な adversarial_review_failed 遷移を記録しないこと', async () => {
    mockResolveWorkflowDir.mockResolvedValueOnce({
      task: { workflowStatus: 'in_progress', id: 1 },
      dir: '/fake/dir/1',
      categoryId: null,
      themeId: null,
    });
    mockFindMany.mockResolvedValueOnce([]);
    mockCheckInvariants.mockResolvedValueOnce([]);
    mockFindUnique.mockResolvedValueOnce(null);
    mockFindUnique.mockResolvedValueOnce({ theme: null });
    mockFindUnique.mockResolvedValueOnce({ workflowStatus: 'in_progress' });
    mockReviewDiffAdversarially.mockResolvedValueOnce({
      verdict: 'fail',
      severity: 92,
      reasons: ['実装が空'],
    });
    mockAttemptVerifyRepair.mockResolvedValueOnce({ bounced: false });
    // The only workflowTransition.findFirst call on this path is
    // wasNonConvergenceCutoffJustRecorded's own read (validateVerify defaults
    // to ok:true here, so status-transition.ts's priorVerifyPass check never runs).
    // The latest row stays the cutoff row for every read, as in the real table.
    mockWorkflowTransitionFindFirst.mockResolvedValue({
      id: 7,
      cause: 'verify_repair_non_convergence',
      createdAt: new Date(),
      metadata: '{}',
    });

    await handleSaveFile({
      params: { taskId: '1', fileType: 'verify' },
      body: 'verify content',
      set: makeSet(),
    });

    expect(mockUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 1, updatedAt: new Date(0) },
        data: expect.objectContaining({ status: 'blocked' }),
      }),
    );
    expect(mockRecordTransition).not.toHaveBeenCalledWith(
      expect.objectContaining({ cause: 'adversarial_review_failed' }),
    );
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
