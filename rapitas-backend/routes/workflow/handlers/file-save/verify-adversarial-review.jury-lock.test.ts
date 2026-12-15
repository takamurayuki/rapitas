/**
 * verify-adversarial-review.jury-lock.test
 *
 * The gate wait limit, the DB jury lock and the pre-apply re-check.
 * Split from the test file for the file-size limit (task 1669).
 */
import { describe, expect, test, beforeEach } from 'bun:test';
import {
  state,
  mockFindUnique,
  mockTaskUpdate,
  appendedEvents,
  completionRecords,
  mockMarkLatestExecutionFailed,
  mockReviewDiffAdversarially,
  mockAttemptVerifyRepair,
  juryRun,
  runAdversarialDiffReview,
  buildParams,
} from './verify-adversarial-review.fixture';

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
    // The completion record binds to the stored verify.md hash.
    state.storedVerifySha = 'sha-v1';
    appendedEvents.length = 0;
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
