import { describe, expect, test } from 'bun:test';
import {
  taskFindUnique,
  review,
  repair,
  recordTransition,
  writeBlockedTask,
  markFailed,
  holdForHumanReview,
  runFallbackJuryGate,
  completions,
  params,
} from './verify-fallback-jury-gate.fixture';

describe('runFallbackJuryGate — review hold', () => {
  test('hold → 保留を書いて評価時の状態（in_progress）で止め、修復にも commit にも進まない', async () => {
    review.mockResolvedValueOnce({
      verdict: 'hold',
      severity: 70,
      reasons: ['差分レビューが成立しませんでした'],
      diffFingerprint: 'fp-A',
      awaitingHuman: { reason: 'jury_unavailable_high_risk', detail: '高リスク' },
    } as never);
    const out = await runFallbackJuryGate(params());
    expect(out).toEqual({ stop: true, phaseStatus: 'in_progress' });
    expect(holdForHumanReview).toHaveBeenCalledWith(
      expect.objectContaining({
        taskId: 9,
        fromStatus: 'in_progress',
        source: 'cli_epilogue',
        review: expect.objectContaining({
          awaitingHuman: expect.objectContaining({ reason: 'jury_unavailable_high_risk' }),
        }),
      }),
    );
    expect(repair).not.toHaveBeenCalled();
    expect(writeBlockedTask).not.toHaveBeenCalled();
    expect(completions()).toEqual([
      expect.objectContaining({ outcome: 'stopped', verdict: 'hold' }),
    ]);
  });

  test('保留が書けなければ（タスクが動いた）現状の status を返し、記録も commit もしない', async () => {
    review.mockResolvedValueOnce({
      verdict: 'hold',
      severity: 70,
      reasons: ['x'],
      diffFingerprint: 'fp-A',
    } as never);
    holdForHumanReview.mockResolvedValueOnce('cas_lost');
    taskFindUnique.mockResolvedValue({ workflowStatus: 'completed' } as never);
    const out = await runFallbackJuryGate(params());
    expect(out.stop).toBe(true);
    expect(out.phaseStatus).toBe('completed');
    expect(completions()).toEqual([]);
  });
});

describe('runFallbackJuryGate', () => {
  test('runs the jury on the epilogue path and lets a pass through', async () => {
    const out = await runFallbackJuryGate(params());
    expect(review).toHaveBeenCalledWith({ taskId: 9, worktreePath: '/wt' });
    expect(out).toEqual({ stop: false });
    // Closed with a record bound to the artifact version and reviewed diff.
    expect(completions()).toEqual([
      expect.objectContaining({
        taskId: 9,
        verifySha256: 'sha-v1',
        diffFingerprint: 'fp-A',
        verdict: 'pass',
        outcome: 'passed',
        source: 'cli_epilogue',
      }),
    ]);
  });

  test('a FAIL bounces to the implementer and records adversarial_review_failed with findings', async () => {
    review.mockResolvedValueOnce({
      verdict: 'fail',
      severity: 70,
      reasons: ['[major] bug（根拠: a.ts:1）'],
      findings: [{ summary: 'bug', evidence: 'a.ts:1', gating: true, examples: ['過去形'] }],
      diffFingerprint: 'fp-A',
    });
    const out = await runFallbackJuryGate(params());
    expect(out).toEqual({ stop: true, phaseStatus: 'plan_approved' });
    expect(repair).toHaveBeenCalledWith(
      9,
      'in_progress',
      expect.stringMatching(/^差分レビュー不合格: \[major\] bug[\s\S]*- 過去形/),
      '# verify',
      // routing2a-fix1: the findings ride on the bounce row; a code bug stays with the implementer.
      {
        findings: [expect.objectContaining({ summary: 'bug', evidence: 'a.ts:1' })],
        route: 'implement',
      },
    );
    expect(markFailed).toHaveBeenCalled();
    expect(recordTransition).toHaveBeenCalledWith(
      expect.objectContaining({
        cause: 'adversarial_review_failed',
        toStatus: 'plan_approved',
        metadata: expect.objectContaining({ source: 'cli_epilogue', findings: expect.any(Array) }),
      }),
    );
    expect(writeBlockedTask).not.toHaveBeenCalled();
    expect(completions()).toEqual([
      expect.objectContaining({ outcome: 'stopped', verdict: 'fail' }),
    ]);
  });

  test('a FAIL whose grounded findings all blame the requirement asks for a replan', async () => {
    review.mockResolvedValueOnce({
      verdict: 'fail',
      severity: 70,
      reasons: ['[major] 受入基準3が計画と矛盾している（根拠: plan.md:12）'],
      findings: [
        {
          severity: 'major',
          summary: '受入基準3が計画と矛盾している',
          evidence: 'plan.md:12',
          gating: true,
        },
      ],
      diffFingerprint: 'fp-A',
    });
    await runFallbackJuryGate(params());
    expect(repair.mock.calls.at(-1)?.[4]).toMatchObject({ route: 'replan' });
  });

  test('a FAIL with repairs exhausted blocks the task instead of committing', async () => {
    review.mockResolvedValueOnce({ verdict: 'fail', severity: 90, reasons: ['x'] });
    repair.mockResolvedValueOnce({ bounced: false });
    const out = await runFallbackJuryGate(params());
    expect(out).toEqual({ stop: true, phaseStatus: 'in_progress' });
    expect(writeBlockedTask).toHaveBeenCalledTimes(1);
    expect(recordTransition).toHaveBeenCalledTimes(1);
    expect(recordTransition).toHaveBeenCalledWith(
      expect.objectContaining({
        cause: 'adversarial_review_failed',
        sessionId: 3,
        metadata: expect.objectContaining({
          source: 'cli_epilogue',
          reason: expect.any(String),
          taskStatusTo: 'blocked',
        }),
      }),
    );
  });

  test('a stale verdict stops without bouncing, blocking or recording', async () => {
    review.mockResolvedValueOnce({ verdict: 'fail', severity: 90, reasons: ['x'] });
    repair.mockResolvedValueOnce({ bounced: false, stale: true });
    const out = await runFallbackJuryGate(params());
    expect(out.stop).toBe(true);
    expect(writeBlockedTask).not.toHaveBeenCalled();
    expect(recordTransition).not.toHaveBeenCalled();
    // A verdict that was not acted on is not a completion.
    expect(completions()).toEqual([]);
  });

  test('skips conflict-resolution tasks like the HTTP path does', async () => {
    taskFindUnique.mockResolvedValueOnce({ title: 'PR #12 の競合を解消', githubPrId: 12 });
    expect(await runFallbackJuryGate(params())).toEqual({
      stop: false,
      skipped: 'conflict_resolution',
    });
    expect(review).not.toHaveBeenCalled();
  });

  test('falls back to the newest session worktree when the epilogue has none', async () => {
    await runFallbackJuryGate(params({ worktreePath: null }));
    expect(review).toHaveBeenCalledWith({ taskId: 9, worktreePath: '/wt/from-session' });
  });

  test('a jury error fails open like the jury itself (no stop)', async () => {
    review.mockRejectedValueOnce(new Error('boom'));
    expect(await runFallbackJuryGate(params())).toEqual({ stop: false });
  });
});
