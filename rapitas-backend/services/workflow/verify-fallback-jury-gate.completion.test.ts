import { describe, expect, test } from 'bun:test';
import {
  state,
  taskFindUnique,
  review,
  runFallbackJuryGate,
  withTaskJuryGate,
  recordJuryGateCompletion,
  JURY_GATE_COMPLETED_EVENT,
  EMPTY_CRITERIA_REVISION,
  completions,
  params,
  type Review,
} from './verify-fallback-jury-gate.fixture';

describe('runFallbackJuryGate — 審査記録の再利用と待機', () => {
  test('skips when a completed gate judged this exact verify.md and diff', async () => {
    await recordJuryGateCompletion({
      taskId: 9,
      verifySha256: 'sha-v1',
      diffFingerprint: 'fp-A',
      criteriaRevision: EMPTY_CRITERIA_REVISION,
      verdict: 'pass',
      outcome: 'passed',
      source: 'http_save',
    });
    const out = await runFallbackJuryGate(params());
    expect(out).toEqual({ stop: false, skipped: 'already_reviewed' });
    expect(review).not.toHaveBeenCalled();
  });

  test('an adversarial_review event alone (no completion record) is NOT reuse', async () => {
    // The old rule: any jury event newer than verify.md meant "judged". The
    // jury appends it before the HTTP path acts, and it names no artifact.
    state.timeline.unshift({
      eventType: 'adversarial_review',
      correlationId: 'task-9',
      payload: { taskId: 9, verdict: 'pass' },
    });
    await runFallbackJuryGate(params());
    expect(review).toHaveBeenCalledTimes(1);
  });

  test('a completion for another verify.md version or another diff is not reuse', async () => {
    const base = {
      taskId: 9,
      verdict: 'pass',
      outcome: 'passed' as const,
      source: 'http_save' as const,
      criteriaRevision: EMPTY_CRITERIA_REVISION,
    };
    await recordJuryGateCompletion({ ...base, verifySha256: 'sha-v0', diffFingerprint: 'fp-A' });
    await recordJuryGateCompletion({ ...base, verifySha256: 'sha-v1', diffFingerprint: 'fp-OLD' });
    await runFallbackJuryGate(params());
    expect(review).toHaveBeenCalledTimes(1);
  });

  test('same verify.md and diff, criteria changed → the jury is called again (design 4.5)', async () => {
    // The passing record was given under other criteria: it must not be reused.
    await recordJuryGateCompletion({
      taskId: 9,
      verifySha256: 'sha-v1',
      diffFingerprint: 'fp-A',
      criteriaRevision: 'revision-of-the-old-criteria',
      verdict: 'pass',
      outcome: 'passed',
      source: 'http_save',
    });
    const out = await runFallbackJuryGate(params());
    expect(review).toHaveBeenCalledTimes(1);
    expect(out).toEqual({ stop: false });
  });

  test('a completion recorded before revisions existed is not reuse', async () => {
    state.timeline.unshift({
      eventType: JURY_GATE_COMPLETED_EVENT,
      correlationId: 'task-9',
      payload: {
        taskId: 9,
        verifySha256: 'sha-v1',
        diffFingerprint: 'fp-A',
        verdict: 'pass',
        outcome: 'passed',
        source: 'http_save',
      },
    });
    await runFallbackJuryGate(params());
    expect(review).toHaveBeenCalledTimes(1);
  });

  test('the completion record names the criteria revision and the run', async () => {
    await runFallbackJuryGate(params());
    expect(completions()).toEqual([
      expect.objectContaining({
        verifySha256: 'sha-v1',
        diffFingerprint: 'fp-A',
        criteriaRevision: EMPTY_CRITERIA_REVISION,
        juryRunId: expect.any(Number),
        outcome: 'passed',
      }),
    ]);
  });

  test('an old review finishing late cannot stand in for a newer verify.md', async () => {
    // Gate 1 starts on verify v1; while its jury runs, verify.md is re-saved
    // as v2 (and the code changes to fp-B). Gate 1's verdict arrives late.
    let finishOld!: () => void;
    review.mockImplementationOnce(
      () =>
        new Promise<Review>((resolve) => {
          finishOld = () =>
            resolve({ verdict: 'pass', severity: 0, reasons: [], diffFingerprint: 'fp-A' });
        }),
    );
    const first = runFallbackJuryGate(params());
    await Bun.sleep(5);
    state.verifySha = 'sha-v2';
    state.currentFp = 'fp-B';
    const second = runFallbackJuryGate(params());
    await Bun.sleep(5);
    expect(review).toHaveBeenCalledTimes(1); // second waits for the first
    finishOld();
    await first;
    const out = await second;
    // The late v1 verdict was recorded for v1 only; v2 got its own review.
    expect(review).toHaveBeenCalledTimes(2);
    expect(out).toEqual({ stop: false });
    expect(completions().map((c) => [c.verifySha256, c.diffFingerprint])).toEqual([
      ['sha-v2', 'fp-B'],
      ['sha-v1', 'fp-A'],
    ]);
  });

  test('waits for an HTTP gate still deciding, then honours its completed FAIL', async () => {
    // HTTP save pipeline holds the per-task gate while its jury + bounce run.
    let releaseHttp!: () => void;
    const http = withTaskJuryGate(9, async () => {
      await new Promise<void>((r) => (releaseHttp = r));
      await recordJuryGateCompletion({
        taskId: 9,
        verifySha256: 'sha-v1',
        diffFingerprint: 'fp-A',
        criteriaRevision: EMPTY_CRITERIA_REVISION,
        verdict: 'fail',
        outcome: 'stopped',
        source: 'http_save',
      });
    });
    taskFindUnique.mockResolvedValue({
      title: 'Add feature',
      githubPrId: null,
      workflowStatus: 'plan_approved',
    } as never);
    const fallback = runFallbackJuryGate(params());
    await Bun.sleep(5);
    expect(review).not.toHaveBeenCalled();
    releaseHttp();
    await http;
    const out = await fallback;
    expect(review).not.toHaveBeenCalled();
    // Never commits over the HTTP rejection; reports the live (bounced) status.
    expect(out).toEqual({ stop: true, phaseStatus: 'plan_approved', skipped: 'already_reviewed' });
  });
});
