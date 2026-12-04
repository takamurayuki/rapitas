import { describe, expect, test, beforeEach } from 'bun:test';
import {
  state,
  taskFindUnique,
  review,
  repair,
  recordTransition,
  markFailed,
  holdForHumanReview,
  juryRun,
  runFallbackJuryGate,
  withTaskJuryGate,
  completions,
  params,
  type Review,
} from './verify-fallback-jury-gate.fixture';

describe('runFallbackJuryGate — gate wait limit (G2 re-review item 2)', () => {
  test('when the HTTP gate is still deciding past the wait limit, the epilogue stops (no review, no commit)', async () => {
    let releaseHttp!: () => void;
    const http = withTaskJuryGate(9, () => new Promise<void>((r) => (releaseHttp = r)));
    taskFindUnique.mockResolvedValue({
      title: 'Add feature',
      githubPrId: null,
      workflowStatus: 'verify_done',
    } as never);
    const out = await runFallbackJuryGate({ ...params(), gateMaxWaitMs: 10 });
    expect(out).toEqual({ stop: true, phaseStatus: 'verify_done', skipped: 'gate_busy' });
    expect(review).not.toHaveBeenCalled();
    expect(repair).not.toHaveBeenCalled();
    expect(completions()).toEqual([]);
    releaseHttp();
    await http;
  });
});

describe('runFallbackJuryGate — DB jury lock (design 4.5.1)', () => {
  beforeEach(() => {
    juryRun.acquire = true;
    juryRun.stillBound = true;
    juryRun.discarded = 0;
  });

  test('another run holds Task.juryRunId → gate_busy: no review, no commit, no record', async () => {
    juryRun.acquire = false;
    taskFindUnique.mockResolvedValue({
      title: 'Add feature',
      githubPrId: null,
      workflowStatus: 'in_progress',
    } as never);
    const out = await runFallbackJuryGate(params());
    expect(out).toEqual({ stop: true, phaseStatus: 'in_progress', skipped: 'gate_busy' });
    expect(review).not.toHaveBeenCalled();
    expect(completions()).toEqual([]);
  });

  test('criteria drifted during the review → stop, nothing applied, no completion record', async () => {
    juryRun.stillBound = false;
    review.mockResolvedValueOnce({
      verdict: 'fail',
      severity: 90,
      reasons: ['基準1を満たさない'],
      diffFingerprint: 'fp-A',
    });
    const out = await runFallbackJuryGate(params());
    expect(out.stop).toBe(true);
    expect(juryRun.discarded).toBe(1);
    expect(repair).not.toHaveBeenCalled();
    expect(holdForHumanReview).not.toHaveBeenCalled();
    expect(markFailed).not.toHaveBeenCalled();
    expect(completions()).toEqual([]);
  });

  test('a PASS that drifted does not let the epilogue commit', async () => {
    juryRun.stillBound = false;
    const out = await runFallbackJuryGate(params());
    expect(out.stop).toBe(true);
    expect(completions()).toEqual([]);
  });
});

describe('runFallbackJuryGate — follow_up record per jury run (task 1547)', () => {
  const FU = { count: 1, reasons: ['受入基準1: [major] 否定'], verdictChanged: true };
  const rows = () =>
    recordTransition.mock.calls
      .map((c) => c[0] as { cause: string; metadata: Record<string, unknown> })
      .filter((t) => t.cause === 'adversarial_review_follow_up');
  // The in-memory state.timeline is newest first.
  const runId = () => completions()[0]?.juryRunId;
  beforeEach(() => {
    juryRun.acquire = true;
    juryRun.stillBound = true;
  });

  test('pass, bounced fail and cut-off fail each record the run id once', async () => {
    const fail = { verdict: 'fail', severity: 70, reasons: ['x'], diffFingerprint: 'fp-A' };
    const cases = [
      { review: { verdict: 'pass', severity: 0, reasons: [], diffFingerprint: 'fp-A' } },
      { review: fail },
      { review: fail, repair: { bounced: false, cutoffRecorded: true } },
    ];
    for (const [i, c] of cases.entries()) {
      state.verifySha = `sha-fu-${i}`; // a new verify.md each round, so no round reuses the last
      recordTransition.mockClear();
      review.mockResolvedValueOnce({ ...c.review, followUp: FU } as Review);
      if (c.repair) repair.mockResolvedValueOnce(c.repair);
      await runFallbackJuryGate(params());
      expect(rows()).toHaveLength(1);
      expect(rows()[0].metadata).toMatchObject({ juryRunId: runId(), source: 'cli_epilogue' });
      expect(completions()[0]?.followUp).toEqual(FU);
    }
  });

  test('a stale verdict, or one that deferred nothing, records nothing', async () => {
    review.mockResolvedValueOnce({
      verdict: 'fail',
      severity: 90,
      reasons: ['x'],
      followUp: FU,
    } as Review);
    repair.mockResolvedValueOnce({ bounced: false, stale: true });
    await runFallbackJuryGate(params());
    expect(rows()).toHaveLength(0);
    await runFallbackJuryGate(params({ verifyContent: '# verify v2' }));
    expect(rows()).toHaveLength(0);
  });
});
