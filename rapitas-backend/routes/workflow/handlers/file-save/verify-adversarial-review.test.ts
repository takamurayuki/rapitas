import { describe, expect, test, beforeEach } from 'bun:test';
import {
  state,
  warnCalls,
  mockFindUnique,
  mockTaskUpdate,
  mockUpdateMany,
  mockTransitionFindFirst,
  mockTransitionUpdate,
  mockTryRecover,
  appendedEvents,
  completionRecords,
  transitionCalls,
  mockRecordTransition,
  mockMarkLatestExecutionFailed,
  mockReviewDiffAdversarially,
  mockAttemptVerifyRepair,
  juryRun,
  runAdversarialDiffReview,
  buildParams,
} from './verify-adversarial-review.fixture';

describe('runAdversarialDiffReview — 非収束カットオフの二重記録防止', () => {
  beforeEach(() => {
    transitionCalls.length = 0;
    warnCalls.length = 0;
    mockRecordTransition.mockClear();
    mockTaskUpdate.mockClear();
    mockMarkLatestExecutionFailed.mockClear();
    mockFindUnique
      .mockReset()
      .mockResolvedValue({ workflowStatus: 'in_progress', updatedAt: new Date(0) });
    mockAttemptVerifyRepair.mockReset().mockResolvedValue({ bounced: false });
  });

  test.each(['recovery_already_used', 'patch_apply_conflict'])(
    'worktree再構築が %s なら理由の行1件と同時にブロックすること',
    async (recoveryReason) => {
      mockTryRecover.mockResolvedValueOnce({ recovered: false, reason: recoveryReason });
      await runAdversarialDiffReview(buildParams());
      expect(mockAttemptVerifyRepair).not.toHaveBeenCalled();
      expect(transitionCalls).toHaveLength(1);
      const row = transitionCalls[0] as unknown as { cause: string; metadata: string };
      expect(row.cause).toBe('adversarial_review_failed');
      expect(JSON.parse(row.metadata)).toMatchObject({
        taskStatusTo: 'blocked',
        recoveryOutcome: recoveryReason,
      });
    },
  );

  test.each([
    'verify_repair_non_repairable',
    'verify_repair_non_convergence',
    'verify_repair_lifetime_exceeded',
    'verify_invariant_no_convergence',
  ])('打ち切り %s の行を補完し、行を追加しないこと', async (cause) => {
    mockAttemptVerifyRepair.mockResolvedValueOnce({ bounced: false, cutoffRecorded: true });
    mockTransitionUpdate.mockClear();
    mockTransitionFindFirst.mockResolvedValue({
      id: 1,
      cause,
      metadata: '{}',
      createdAt: new Date(),
    });

    const result = await runAdversarialDiffReview(buildParams());

    expect(transitionCalls).toHaveLength(0);
    expect(mockTransitionUpdate).toHaveBeenCalledTimes(1);
    const completed = mockTransitionUpdate.mock.calls[0][0] as { data: { metadata: string } };
    expect(JSON.parse(completed.data.metadata).taskStatusTo).toBe('blocked');
    mockTransitionFindFirst.mockResolvedValue(null);
    // ブロック処理・実行失敗マークは cutoffRecorded の値に関わらず従来どおり実行される。
    expect(mockTaskUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 715, updatedAt: new Date(0) },
        data: expect.objectContaining({ status: 'blocked' }),
      }),
    );
    expect(mockMarkLatestExecutionFailed).toHaveBeenCalledTimes(1);
    expect(result.verifyGateBlocked).toBe(true);
  });

  test('cutoffRecorded が undefined（予算枯渇など非収束カットオフ以外）なら従来どおり記録すること', async () => {
    mockAttemptVerifyRepair.mockResolvedValueOnce({ bounced: false });

    await runAdversarialDiffReview(buildParams());

    expect(transitionCalls.filter((c) => c.cause === 'adversarial_review_failed')).toHaveLength(1);
    expect(transitionCalls).toHaveLength(1);
    const row = transitionCalls[0] as unknown as { metadata: string };
    expect(JSON.parse(row.metadata)).toMatchObject({
      taskStatusTo: 'blocked',
      severity: 92,
      reasons: ['実装が空'],
    });
    expect(mockTaskUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 715, updatedAt: new Date(0) },
        data: expect.objectContaining({ status: 'blocked' }),
      }),
    );
  });
});

describe('runAdversarialDiffReview — stale-verdict compare-and-swap (task 783)', () => {
  beforeEach(() => {
    transitionCalls.length = 0;
    warnCalls.length = 0;
    mockRecordTransition.mockClear();
    mockTaskUpdate.mockClear();
    mockMarkLatestExecutionFailed.mockClear();
    mockFindUnique
      .mockReset()
      .mockResolvedValue({ workflowStatus: 'in_progress', updatedAt: new Date(0) });
    mockAttemptVerifyRepair.mockReset().mockResolvedValue({ bounced: false });
  });

  test('タスクが審査中の in_progress から既に離脱していれば rollback を完全にスキップし reasons 付きで警告すること', async () => {
    mockFindUnique.mockReset().mockResolvedValue({ workflowStatus: 'completed' });

    const result = await runAdversarialDiffReview(buildParams());

    expect(result.staleVerifyRequest).toBe(true);
    expect(result.newStatus).toBe('completed');
    expect(result.verifyGateBlocked).toBe(false);
    expect(mockTaskUpdate).not.toHaveBeenCalled();
    expect(mockUpdateMany).not.toHaveBeenCalled();
    expect(transitionCalls).toHaveLength(0);

    const staleWarn = warnCalls.find(
      ([, msg]) =>
        msg ===
        '[Workflow] Adversarial review FAIL arrived after the workflow moved on — skipping rollback entirely',
    );
    expect(staleWarn).toBeDefined();
    expect((staleWarn?.[0] as { reasons?: string[] })?.reasons).toEqual(['実装が空']);
  });
});

describe('runAdversarialDiffReview — completion record (G2 review item 1)', () => {
  beforeEach(() => {
    appendedEvents.length = 0;
    state.storedVerifySha = 'sha-v1';
    mockFindUnique
      .mockReset()
      .mockResolvedValue({ workflowStatus: 'in_progress', updatedAt: new Date(0) });
    mockAttemptVerifyRepair.mockReset().mockResolvedValue({ bounced: false });
    mockReviewDiffAdversarially.mockReset();
  });

  test('a PASS is recorded after the gate, bound to verify.md sha256 and the reviewed diff', async () => {
    mockReviewDiffAdversarially.mockResolvedValueOnce({
      verdict: 'pass',
      severity: 0,
      reasons: [],
      diffFingerprint: 'fp-A',
    });
    const out = await runAdversarialDiffReview(buildParams());
    expect(out.verifyGateBlocked).toBe(false);
    expect(completionRecords()).toEqual([
      expect.objectContaining({
        taskId: 715,
        verifySha256: 'sha-v1',
        diffFingerprint: 'fp-A',
        verdict: 'pass',
        outcome: 'passed',
        source: 'http_save',
      }),
    ]);
  });

  test('a FAIL that blocked is recorded as stopped — only after the block was written', async () => {
    mockReviewDiffAdversarially.mockResolvedValueOnce({
      verdict: 'fail',
      severity: 90,
      reasons: ['x'],
      diffFingerprint: 'fp-A',
    });
    let blockedBeforeRecord = false;
    mockTaskUpdate.mockImplementationOnce(async () => {
      blockedBeforeRecord = completionRecords().length === 0;
      return {};
    });
    await runAdversarialDiffReview(buildParams());
    expect(blockedBeforeRecord).toBe(true);
    expect(completionRecords()).toEqual([expect.objectContaining({ outcome: 'stopped' })]);
  });

  test('the sha256 is the one read BEFORE the review (a re-save mid-review is not covered)', async () => {
    mockReviewDiffAdversarially.mockImplementationOnce(async () => {
      state.storedVerifySha = 'sha-v2'; // verify.md re-saved while the jury ran
      return { verdict: 'pass', severity: 0, reasons: [], diffFingerprint: 'fp-A' };
    });
    await runAdversarialDiffReview(buildParams());
    expect(completionRecords()).toEqual([expect.objectContaining({ verifySha256: 'sha-v1' })]);
  });

  test('a stale verdict (task moved on) writes no completion record', async () => {
    mockReviewDiffAdversarially.mockResolvedValueOnce({
      verdict: 'fail',
      severity: 90,
      reasons: ['x'],
      diffFingerprint: 'fp-A',
    });
    mockFindUnique.mockReset().mockResolvedValue({ workflowStatus: 'completed' });
    const out = await runAdversarialDiffReview(buildParams());
    expect(out.staleVerifyRequest).toBe(true);
    expect(completionRecords()).toEqual([]);
  });
});

describe('runAdversarialDiffReview — review gap (task 1878)', () => {
  const unknown = { verdict: 'unknown', severity: 0, reasons: [] };
  beforeEach(() => {
    state.storedVerifySha = 'sha-v1';
    mockFindUnique
      .mockReset()
      .mockResolvedValue({ workflowStatus: 'in_progress', updatedAt: new Date(0) });
    mockReviewDiffAdversarially.mockReset();
    juryRun.stillBound = true;
  });

  test('a disabled review returns a review gap', async () => {
    mockReviewDiffAdversarially.mockResolvedValueOnce({ ...unknown, unknownReason: 'disabled' });
    const out = await runAdversarialDiffReview(buildParams());
    expect(out.verifyGateBlocked).toBe(false);
    expect(out.reviewGap).toMatchObject({ result: 'unreviewed' });
  });

  test('an unanswered or thrown review returns an unreviewed gap', async () => {
    mockReviewDiffAdversarially.mockResolvedValueOnce({ ...unknown, unavailableRisk: {} });
    const unanswered = await runAdversarialDiffReview(buildParams());
    expect(unanswered.reviewGap).toMatchObject({ result: 'unreviewed' });
    mockReviewDiffAdversarially.mockRejectedValueOnce(new Error('jury crashed'));
    const thrown = await runAdversarialDiffReview(buildParams());
    expect(thrown.reviewGap).toMatchObject({ result: 'unreviewed' });
  });

  test('an empty diff returns a skipped gap', async () => {
    mockReviewDiffAdversarially.mockResolvedValueOnce(unknown);
    const out = await runAdversarialDiffReview(buildParams());
    expect(out.reviewGap).toMatchObject({ result: 'skipped' });
  });

  test('a pass carries no review gap', async () => {
    mockReviewDiffAdversarially.mockResolvedValueOnce({ ...unknown, verdict: 'pass' });
    const out = await runAdversarialDiffReview(buildParams());
    expect(out.reviewGap).toBeUndefined();
  });

  test('a discarded verdict carries no review gap', async () => {
    juryRun.stillBound = false;
    mockReviewDiffAdversarially.mockResolvedValueOnce({ ...unknown, unknownReason: 'error' });
    const out = await runAdversarialDiffReview(buildParams());
    juryRun.stillBound = true;
    expect(out.staleVerifyRequest).toBe(true);
    expect(out.reviewGap).toBeUndefined();
  });
});
