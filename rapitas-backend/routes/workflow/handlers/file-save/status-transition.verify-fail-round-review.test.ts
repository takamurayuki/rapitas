/**
 * status-transition.verify-fail-round-review.test
 *
 * Task 1955: a verifier-fail round also runs the adversarial diff review once, and the
 * blocker/major findings ride on the SAME bounce reason. Entry point under test:
 * runVerifySaveGate. attemptVerifyRepair is stubbed, so the reason it receives is the
 * reason the `verify_repair` record would carry.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';
import {
  fakeJuryRunModule,
  fakeJuryRunState,
} from '../../../../services/workflow/jury-review-run.test-helpers';

const VERIFIER_REASON = 'VERIFIER_REASON: criterion 2 not met';
const HEADING = '【差分レビューの指摘（同じ周回）】';

type Finding = {
  severity: 'blocker' | 'major' | 'minor';
  summary: string;
  evidence?: string;
  gating: boolean;
  needsCheck?: boolean;
  verification?: string;
  deferred?: string;
};
type Review = { verdict: string; findings?: Finding[]; diffFingerprint?: string } | null;

let reviewImpl: () => Promise<Review> = async () => null;
const reviewDiff = mock(async (_p: unknown) => reviewImpl());
// Stand-in for the verify_repair record: attemptVerifyRepair persists exactly the reason it is given.
const records: Array<{ cause: string; reason: string }> = [];
const attemptRepair = mock(async (...a: unknown[]) => {
  records.push({ cause: 'verify_repair', reason: a[2] as string });
  return {
    bounced: true,
    newStatus: 'in_progress',
    attempt: 1,
  };
});
let sessionDelayMs = 0;
const completion = mock(async (_p: unknown) => {});
const sources: string[] = [];
const juryState = fakeJuryRunState(() => 'sha');
let verifierOk = false;
let maxRepairs = 10;
let priorRepairs = 0;
let lifetimeRepairs = 0;
let nonConvergence = false;
let roundReasons: string[] = [];
let roundsContinued = false;
let failReasonOverride: string | null = null;
let precheckThrows = false;

mock.module('../../../../config/logger', () => ({
  createLogger: () => ({ info() {}, warn() {}, error() {}, debug() {} }),
}));
mock.module('../../../../config', () => ({
  prisma: {
    agentSession: {
      findFirst: async () => {
        if (sessionDelayMs) await new Promise((res) => setTimeout(res, sessionDelayMs));
        return { worktreePath: '/wt' };
      },
    },
  },
}));
mock.module('../../../../config/database', () => ({ prisma: {} }));
mock.module('./shared', () => ({
  markLatestExecutionFailed: async () => {},
  wasNonConvergenceCutoffJustRecorded: async () => false,
}));
mock.module('../../../../services/workflow/requirement-replan-service', () => ({
  attemptRequirementReplan: async () => ({ committed: false, reason: 'no_mismatch' }),
}));
const realValidator = await import('../../../../services/workflow/phase-output-validator');
mock.module('../../../../services/workflow/phase-output-validator', () => ({
  ...realValidator,
  validateVerify: () =>
    verifierOk
      ? { ok: true, severity: 0, summary: '', missingSections: [] }
      : {
          ok: false,
          severity: 80,
          summary: failReasonOverride ?? VERIFIER_REASON,
          missingSections: [],
        },
}));
mock.module('../../../../services/workflow/plan-for-verify', () => ({
  loadPlanContentForVerify: async () => '',
}));
mock.module('../../../../services/workflow/verify-claim-loader', () => ({
  loadMeasuredVerification: async () => null,
}));
mock.module('../../../../services/workflow/zero-diff-pr-verify-claim', () => ({
  allowZeroDiffTestsNotRun: async (
    _t: unknown,
    _c: unknown,
    _p: unknown,
    _m: unknown,
    v: unknown,
  ) => v,
}));
mock.module('../../../../services/workflow/verify-draft/verify-draft-gate', () => ({
  observeDraftShadow: async () => null,
  applyDraftRejections: async (v: unknown) => v,
}));
mock.module('../../../../services/workflow/zero-diff-pr-completion', () => ({
  inspectZeroDiffTarget: async () => ({ kind: 'not_applicable' }),
}));
mock.module('../../../../services/workflow/verify-self-repair', () => ({
  attemptVerifyRepair: attemptRepair,
}));
mock.module('../../../../services/workflow/verify-self-repair-budget', () => ({
  REPAIR_CAUSE: 'verify_repair',
  resolveMaxRepairs: async () => {
    if (precheckThrows) throw new Error('db down');
    return maxRepairs;
  },
  countPriorRepairs: async () => priorRepairs,
  countLifetimeRepairs: async () => lifetimeRepairs,
  resolveRepairWindowStart: async () => null,
  detectRepairNonConvergence: async () => ({ cutoff: nonConvergence }),
}));
mock.module('../../../../services/workflow/verify-tamper-verdict', () => ({
  isTamperOnlyVerdict: (r: string) => r.includes('TAMPER_ONLY'),
  recordRepairCutoff: async () => {},
  resolveImplementEntryStatus: () => 'in_progress',
  hasFreshVerifyRejection: async () => false,
}));
const causes = await import('../../../../services/workflow/verify-rounds-causes');
mock.module('../../../../services/workflow/verify-rounds-count', () => ({
  ...causes,
  PLAN_APPROVAL_CAUSES: ['auto_approve_plan', 'manual_plan_approved'],
  VERIFY_ROUNDS_ASK_AFTER: 3,
  summarizeRoundsSinceApproval: () => ({ reasons: [], continued: false }),
  countRoundsSinceApproval: async () => ({ reasons: roundReasons, continued: roundsContinued }),
}));
mock.module('../../../../services/agents/verification/adversarial-diff-review', () => ({
  reviewDiffAdversarially: reviewDiff,
}));
class FakeBusy extends Error {}
mock.module('../../../../services/workflow/jury-follow-up-record', () => ({
  recordFollowUpDeferral: async () => null,
}));
mock.module('../../../../services/workflow/verify-jury-completion', () => ({
  JuryGateBusyError: FakeBusy,
  withTaskJuryGate: async (_id: number, fn: () => Promise<unknown>) => fn(),
  recordJuryGateCompletion: completion,
  readVerifySha256: async () => 'sha',
  JURY_GATE_COMPLETED_EVENT: 'adversarial_review_gate_completed',
}));
const fakeRun = fakeJuryRunModule(juryState);
mock.module('../../../../services/workflow/jury-review-run', () => ({
  ...fakeRun,
  withJuryRun: (p: { taskId: number; source: string }, ...rest: unknown[]) => {
    sources.push(p.source);
    return (fakeRun.withJuryRun as (...a: unknown[]) => Promise<unknown>)(p, ...rest);
  },
}));

const { runVerifySaveGate } = await import('./status-transition-verify-gate');

const run = (extra: Record<string, unknown> = {}) =>
  runVerifySaveGate({
    taskId: 1955,
    currentStatus: 'in_progress',
    savedContent: 'verify body',
    ...extra,
  });
const reasonSent = () => attemptRepair.mock.calls[0][2] as string;
const blocker: Finding = {
  severity: 'blocker',
  summary: 'BLOCKER_SUMMARY',
  evidence: 'a.ts:10',
  gating: true,
};
const major: Finding = {
  severity: 'major',
  summary: 'MAJOR_SUMMARY',
  evidence: 'b.ts:5',
  gating: true,
};
const minor: Finding = { severity: 'minor', summary: 'MINOR_SUMMARY', gating: false };

beforeEach(() => {
  reviewImpl = async () => null;
  reviewDiff.mockClear();
  attemptRepair.mockClear();
  completion.mockClear();
  sources.length = 0;
  records.length = 0;
  sessionDelayMs = 0;
  juryState.acquire = true;
  juryState.finished.length = 0;
  verifierOk = false;
  maxRepairs = 10;
  priorRepairs = 0;
  lifetimeRepairs = 0;
  nonConvergence = false;
  roundReasons = [];
  roundsContinued = false;
  failReasonOverride = null;
  precheckThrows = false;
});

describe('verifier-fail round review (task 1955)', () => {
  test('appends the review findings to the single verify_repair reason', async () => {
    reviewImpl = async () => ({ verdict: 'fail', findings: [blocker, major, minor] });
    const result = await run();
    expect(reviewDiff).toHaveBeenCalledTimes(1);
    expect(attemptRepair).toHaveBeenCalledTimes(1);
    expect(records).toHaveLength(1);
    expect(records[0].cause).toBe('verify_repair');
    const reason = reasonSent();
    expect(reason.startsWith(VERIFIER_REASON)).toBe(true);
    expect(reason.indexOf(HEADING)).toBeGreaterThan(VERIFIER_REASON.length - 1);
    expect(reason.indexOf('BLOCKER_SUMMARY')).toBeGreaterThan(reason.indexOf(HEADING));
    expect(reason).toContain('- [major] MAJOR_SUMMARY（根拠: b.ts:5）');
    expect(reason).not.toContain('MINOR_SUMMARY');
    expect(result).toMatchObject({ replanned: false, verifyRepairBounced: true });
  });

  test('lists each blocker and major finding', async () => {
    reviewImpl = async () => ({ verdict: 'fail', findings: [blocker, major] });
    await run();
    expect(reasonSent().match(/^- \[(blocker|major)\]/gm)).toHaveLength(2);
  });

  test('marks a finding without evidence as needing a check', async () => {
    reviewImpl = async () => ({
      verdict: 'pass',
      findings: [{ severity: 'major', summary: 'NO_GROUNDS', gating: false, needsCheck: true }],
    });
    await run();
    expect(reasonSent()).toContain('- [major] NO_GROUNDS（要確認: 根拠なし）');
  });

  test('records the fail-round run with source verifier_fail_round and no receipt', async () => {
    reviewImpl = async () => ({ verdict: 'fail', findings: [blocker], diffFingerprint: 'fp' });
    await run();
    expect(sources).toEqual(['verifier_fail_round']);
    expect(juryState.finished).toHaveLength(1);
    expect(juryState.finished[0]).toMatchObject({ status: 'applied', outcome: null });
    expect(completion).not.toHaveBeenCalled();
  });

  test('leaves out findings the verifier refuted or that moved to a follow-up concern', async () => {
    reviewImpl = async () => ({
      verdict: 'fail',
      findings: [
        { ...major, summary: 'REFUTED_ONE', verification: 'refuted' },
        { ...major, summary: 'DEFERRED_ONE', deferred: 'follow_up' },
        blocker,
      ],
    });
    await run();
    expect(reasonSent()).toContain('BLOCKER_SUMMARY');
    expect(reasonSent()).not.toContain('REFUTED_ONE');
    expect(reasonSent()).not.toContain('DEFERRED_ONE');
  });

  test('omits the section when the review has no findings', async () => {
    reviewImpl = async () => ({ verdict: 'pass', findings: [] });
    await run();
    expect(reviewDiff).toHaveBeenCalledTimes(1);
    expect(attemptRepair).toHaveBeenCalledTimes(1);
    expect(reasonSent()).toBe(VERIFIER_REASON);
  });

  test('omits the section for minor-only findings', async () => {
    reviewImpl = async () => ({ verdict: 'pass', findings: [minor] });
    await run();
    expect(reasonSent()).toBe(VERIFIER_REASON);
  });

  test('adds nothing when the review is hold or unknown', async () => {
    for (const verdict of ['hold', 'unknown']) {
      attemptRepair.mockClear();
      reviewImpl = async () => ({ verdict, findings: [blocker] });
      await run();
      expect(reasonSent()).toBe(VERIFIER_REASON);
    }
  });

  test('bounces once when the review throws or times out', async () => {
    reviewImpl = async () => {
      throw new Error('model unavailable');
    };
    await run();
    expect(attemptRepair).toHaveBeenCalledTimes(1);
    expect(reasonSent()).toBe(VERIFIER_REASON);

    attemptRepair.mockClear();
    reviewImpl = () => new Promise<Review>(() => {});
    await run({ failRoundReviewTimeoutMs: 20 });
    expect(attemptRepair).toHaveBeenCalledTimes(1);
    expect(reasonSent()).toBe(VERIFIER_REASON);
  });

  test('bounces once when the jury gate is busy', async () => {
    juryState.acquire = false;
    reviewImpl = async () => ({ verdict: 'fail', findings: [blocker] });
    await run();
    expect(reviewDiff).not.toHaveBeenCalled();
    expect(attemptRepair).toHaveBeenCalledTimes(1);
    expect(reasonSent()).toBe(VERIFIER_REASON);
  });

  describe('does not run the review when a cutoff applies', () => {
    const cases: Array<[string, () => void]> = [
      ['repair attempts exhausted', () => (priorRepairs = 10)],
      ['repairs disabled', () => (maxRepairs = 0)],
      ['lifetime cap', () => (lifetimeRepairs = 1000)],
      ['non-convergence', () => (nonConvergence = true)],
      ['tamper-only verdict', () => (failReasonOverride = 'TAMPER_ONLY')],
    ];
    for (const [name, arrange] of cases) {
      test(name, async () => {
        arrange();
        reviewImpl = async () => ({ verdict: 'fail', findings: [blocker] });
        await run();
        expect(reviewDiff).not.toHaveBeenCalled();
        expect(attemptRepair).toHaveBeenCalledTimes(1);
        expect(reasonSent()).not.toContain(HEADING);
      });
    }
    test('exactly one below the cap still reviews', async () => {
      priorRepairs = 9;
      reviewImpl = async () => ({ verdict: 'fail', findings: [blocker] });
      await run();
      expect(reviewDiff).toHaveBeenCalledTimes(1);
    });
  });

  test('does not run the review when the fourth-round question fires', async () => {
    roundReasons = ['r1', 'r2', 'r3'];
    reviewImpl = async () => ({ verdict: 'fail', findings: [blocker] });
    await run();
    expect(reviewDiff).not.toHaveBeenCalled();
    expect(attemptRepair).toHaveBeenCalledTimes(1);
    expect(reasonSent()).toBe(VERIFIER_REASON);
  });

  test('reviews when the fourth-round question was already answered or only 2 rounds passed', async () => {
    reviewImpl = async () => ({ verdict: 'fail', findings: [blocker] });
    roundReasons = ['r1', 'r2', 'r3'];
    roundsContinued = true;
    await run();
    roundsContinued = false;
    roundReasons = ['r1', 'r2'];
    await run();
    expect(reviewDiff).toHaveBeenCalledTimes(2);
  });

  test('askAtManyRounds and the pre-check read the same fourth-round condition', async () => {
    const { askAtManyRounds, wouldAskAtManyRounds } =
      await import('../../../../services/workflow/verify-rounds-question');
    const ask = () =>
      askAtManyRounds(
        {
          taskId: 1955,
          task: { workflowStatus: 'in_progress', updatedAt: new Date(0) },
          currentStatus: 'in_progress',
          verifyContent: 'v',
        },
        'now',
      );
    // Cases where the real entry point does not ask: the pre-check must say no as well.
    for (const [reasons, continued] of [
      [['a', 'b'], false],
      [['a', 'b', 'c'], true],
    ] as const) {
      roundReasons = [...reasons];
      roundsContinued = continued;
      expect(await ask()).toBe(false);
      expect(await wouldAskAtManyRounds(1955)).toBe(false);
    }
    roundReasons = ['a', 'b', 'c'];
    roundsContinued = false;
    expect(await wouldAskAtManyRounds(1955)).toBe(true);
  });

  test('does not run the fail-round review on a verifier pass', async () => {
    verifierOk = true;
    reviewImpl = async () => ({ verdict: 'fail', findings: [blocker] });
    const result = await run();
    expect(reviewDiff).not.toHaveBeenCalled();
    expect(attemptRepair).not.toHaveBeenCalled();
    expect(result).toMatchObject({ replanned: false, newStatus: 'verify_done' });
  });

  test('reviews again on the next round after a fail-round pass', async () => {
    reviewImpl = async () => ({ verdict: 'pass', findings: [], diffFingerprint: 'same' });
    await run();
    expect(completion).not.toHaveBeenCalled();
    // Next round: the verifier passes, and the passing-round review runs from scratch under http_save.
    verifierOk = true;
    const next = await run();
    expect(next).toMatchObject({ replanned: false, newStatus: 'verify_done' });
    const { runAdversarialDiffReview } = await import('./verify-adversarial-review');
    await runAdversarialDiffReview({
      taskId: 1955,
      fileType: 'verify',
      newStatus: 'verify_done',
      verifyGateBlocked: false,
      isConflictResolutionTask: false,
      savedContent: 'v',
      preferredBaseBranchForVerify: null,
    });
    expect(reviewDiff).toHaveBeenCalledTimes(2);
    expect(sources).toEqual(['verifier_fail_round', 'http_save']);
    expect(completion).toHaveBeenCalledTimes(1);
    expect(completion.mock.calls[0][0]).toMatchObject({ source: 'http_save' });
  });

  test('lists every blocker and major finding, however many there are', async () => {
    reviewImpl = async () => ({
      verdict: 'fail',
      findings: Array.from({ length: 12 }, (_, i) => ({ ...major, summary: `MAJOR_${i + 1}_END` })),
    });
    await run();
    for (let i = 1; i <= 12; i++) expect(reasonSent()).toContain(`MAJOR_${i}_END`);
  });

  test('the deadline covers the lock and session reads, not just the review call', async () => {
    sessionDelayMs = 300;
    reviewImpl = async () => ({ verdict: 'fail', findings: [blocker] });
    const t0 = Date.now();
    await run({ failRoundReviewTimeoutMs: 30 });
    expect(Date.now() - t0).toBeLessThan(200);
    expect(attemptRepair).toHaveBeenCalledTimes(1);
    expect(reasonSent()).toBe(VERIFIER_REASON);
  });

  test('a failing pre-check reads as no cutoff: the review runs and the bounce goes ahead', async () => {
    // NOTE: a throwing pre-check reads as "not a cutoff", so the review runs and the bounce goes ahead.
    reviewImpl = async () => ({ verdict: 'fail', findings: [major] });
    precheckThrows = true;
    await run();
    expect(reviewDiff).toHaveBeenCalledTimes(1);
    expect(attemptRepair).toHaveBeenCalledTimes(1);
  });
});
