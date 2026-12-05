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

describe('runAdversarialDiffReview — gate wait limit (G2 re-review item 2)', () => {
  test('when the other gate is still deciding past the wait limit, this save stops without reviewing or committing', async () => {
    const { withTaskJuryGate } =
      await import('../../../../services/workflow/verify-jury-completion');
    appendedEvents.length = 0;
    mockReviewDiffAdversarially.mockReset();
    mockTaskUpdate.mockClear();
    let releaseOther!: () => void;
    const other = withTaskJuryGate(715, () => new Promise<void>((r) => (releaseOther = r)));
    const out = await runAdversarialDiffReview({ ...buildParams(), gateMaxWaitMs: 10 });
    // Stale = downstream skips both rollback and commit/PR; the holder decides.
    expect(out).toEqual({
      newStatus: 'verify_done',
      verifyGateBlocked: false,
      staleVerifyRequest: true,
    });
    expect(mockReviewDiffAdversarially).not.toHaveBeenCalled();
    expect(mockTaskUpdate).not.toHaveBeenCalled();
    expect(completionRecords()).toEqual([]);
    releaseOther();
    await other;
  });
});

describe('runAdversarialDiffReview — DB jury lock and pre-apply re-check (design 4.5.1)', () => {
  beforeEach(() => {
    juryRun.acquire = true;
    juryRun.stillBound = true;
    juryRun.discarded = 0;
    juryRun.finished.length = 0;
    mockTaskUpdate.mockClear();
    mockMarkLatestExecutionFailed.mockClear();
    mockReviewDiffAdversarially.mockReset();
    mockAttemptVerifyRepair.mockReset().mockResolvedValue({ bounced: false });
    mockFindUnique
      .mockReset()
      .mockResolvedValue({ workflowStatus: 'in_progress', updatedAt: new Date(0) });
  });

  test('the completion record carries the criteria revision and the run id', async () => {
    mockReviewDiffAdversarially.mockResolvedValueOnce({
      verdict: 'pass',
      severity: 0,
      reasons: [],
      diffFingerprint: 'fp-A',
    });
    await runAdversarialDiffReview(buildParams());
    const last = completionRecords().at(-1);
    expect(last).toEqual(
      expect.objectContaining({
        criteriaRevision: juryRun.criteriaRevision,
        juryRunId: expect.any(Number),
      }),
    );
    expect(juryRun.finished.at(-1)).toEqual(
      expect.objectContaining({ status: 'applied', outcome: 'passed', diffFingerprint: 'fp-A' }),
    );
  });

  test('another run holds the lock → no review, stale (no rollback, no commit/PR)', async () => {
    juryRun.acquire = false;
    const before = completionRecords().length;
    const out = await runAdversarialDiffReview(buildParams());
    expect(out.staleVerifyRequest).toBe(true);
    expect(mockReviewDiffAdversarially).not.toHaveBeenCalled();
    expect(completionRecords().length).toBe(before);
  });

  test('drift after a FAIL → discarded: no bounce, no block, no completion record, stale', async () => {
    juryRun.stillBound = false;
    mockReviewDiffAdversarially.mockResolvedValueOnce({
      verdict: 'fail',
      severity: 90,
      reasons: ['基準2を満たさない'],
      diffFingerprint: 'fp-A',
    });
    const before = completionRecords().length;
    const out = await runAdversarialDiffReview(buildParams());
    expect(out.staleVerifyRequest).toBe(true);
    expect(juryRun.discarded).toBe(1);
    expect(mockAttemptVerifyRepair).not.toHaveBeenCalled();
    expect(mockTaskUpdate).not.toHaveBeenCalled();
    expect(mockMarkLatestExecutionFailed).not.toHaveBeenCalled();
    expect(completionRecords().length).toBe(before);
  });

  test('drift after a PASS → stale, so the pipeline does not commit', async () => {
    juryRun.stillBound = false;
    mockReviewDiffAdversarially.mockResolvedValueOnce({
      verdict: 'pass',
      severity: 0,
      reasons: [],
      diffFingerprint: 'fp-A',
    });
    const before = completionRecords().length;
    const out = await runAdversarialDiffReview(buildParams());
    expect(out.staleVerifyRequest).toBe(true);
    expect(completionRecords().length).toBe(before);
  });
});
