/**
 * workflow-cli-executor-verify-gate.verifier-eligibility テスト
 *
 * CLI/オーケストレータの verify エピローグで、検証役の適格性判定を PR の有無に
 * かかわらず必ず通すことを、実物の verifier-eligibility を通して固定する（G2
 * routing1 再レビュー指摘3）。以前は判定が `!prSatisfied` の中（fallback 陪審
 * ゲート）にしかなく、既存 PR の再検証では不適格な検証役でも完了へ進めた。
 * エピローグは実行後なので、実モデル未報告は未確認として保留する（指摘5）。
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';
import {
  EXISTING_WORKTREE,
  installReliefEvidenceMocks,
  recordedTierVerdicts,
  reliefEvidence,
  resetReliefEvidence,
} from './verifier-tier-relief/relief-evidence.fixture';

const noopLogger = { info() {}, error() {}, warn() {}, debug() {}, fatal() {} };
mock.module('../../config/logger', () => ({
  createLogger: () => noopLogger,
  logger: noopLogger,
  getBackendLogFilePath: () => '/tmp/backend.log',
}));
const receipt = { taskId: 1471 };
mock.module('./requirement-replan-service', () => ({
  attemptRequirementReplan: async () => ({
    committed: false,
    reason: 'no_mismatch',
    completionReceipt: receipt,
  }),
}));
const completeReview = mock(async (_db: unknown, _r: unknown, _c: unknown) => ({
  committed: true,
  reason: 'verify_passed',
}));
mock.module('./requirement-replan-commit', () => ({
  completeReviewedTask: completeReview,
  assertReviewedTaskCurrent: async () => undefined,
}));
mock.module('../../config', () => ({ prisma: { task: { update: async () => ({}) } } }));
mock.module('./transition-recorder', () => ({ recordTransition: async () => undefined }));
mock.module('./workflow-file-utils', () => ({ readWorkflowFile: async () => '# verify' }));
// Task 1954: the finished-screen gate is pinned in workflow-cli-executor-verify-gate.screen-mock.test.ts;
// here it owes no check, and the real one would read the minimal prisma double above.
mock.module('./workflow-cli-executor-screen-mock-gate', () => ({
  gateScreenMockBeforeCliPr: async () => null,
}));
mock.module('./completion-gate', () => ({
  evaluateCompletionGate: async () => ({ allow: true, reason: 'real diff' }),
}));
mock.module('./durable-blocked-write', () => ({ writeBlockedStatusDurable: async () => {} }));
mock.module('./verify-self-repair', () => ({
  hasFreshVerifyRejection: async () => false,
  attemptVerifyRepair: async () => ({ bounced: false, stale: false }),
}));
const autoCommit = mock(async () => ({}));
mock.module('../../routes/workflow/workflow-auto-commit', () => ({
  performAutoCommitAndPR: autoCommit,
  isNoChangeCompletion: () => false,
}));
let prLinked = true;
mock.module('./workflow-cli-executor-helpers', () => ({
  taskHasLinkedPr: async () => prLinked,
  wasVerifyValidationFailureJustRecorded: async () => false,
}));
mock.module('./verify-settle-artifact-recovery', () => ({
  isAwaitingRequiredMerge: async () => false,
  isAwaitingStagedPrCompletion: async () => false,
}));
mock.module('./required-merge-hold', () => ({
  holdForRequiredMerge: async () => true,
  AWAITING_REQUIRED_MERGE_CAUSE: 'verify_awaiting_required_merge',
}));
mock.module('./pr-in-flight-wait', () => ({
  waitForInFlightPr: async () => true,
  PR_CREATION_IN_FLIGHT_ERROR: 'in flight',
}));
const fallbackJury = mock(async (_p: unknown) => ({ stop: false }));
mock.module('./verify-fallback-jury-gate', () => ({ runFallbackJuryGate: fallbackJury }));

// Real verifier-eligibility, fed by these execution records.
let verifierModel: string | null = 'claude-opus-5-5';
let dbDown = false;
mock.module('../../config/database', () => ({
  prisma: {
    agentExecution: {
      findFirst: async () => {
        if (dbDown) throw new Error('db down');
        return {
          modelName: verifierModel,
          status: 'post_processing',
          session: { mode: 'workflow-verifier' },
        };
      },
      findMany: async () => [{ modelName: 'claude-opus-5-5' }],
    },
    workflowRoleConfig: { findFirst: async () => ({ modelId: 'claude-opus-5-5' }) },
    // Read by the tier relief (task 1589).
    agentSession: { findFirst: async () => ({ worktreePath: EXISTING_WORKTREE }) },
    task: { findUnique: async () => ({ title: 'Implement requirement', description: null }) },
  },
}));
installReliefEvidenceMocks();
const holdForHumanReview = mock(
  async (_p: Record<string, unknown>): Promise<'held' | 'cas_lost'> => 'held',
);
mock.module('./review-hold', () => ({ holdForHumanReview }));

const { resolveVerifyPhaseStatus } = await import('./workflow-cli-executor-verify-gate');

const params = () =>
  ({
    taskId: 1471,
    transition: { role: 'verifier', outputFile: 'verify', nextStatus: 'completed' },
    session: { id: 9 },
    currentWfStatus: 'in_progress',
    fileContent: '# 検証結果',
    validation: { ok: true, severity: 0, summary: 'ok', missingSections: [] },
    resolvedWorktreePath: '/wt',
  }) as unknown as Parameters<typeof resolveVerifyPhaseStatus>[0];

beforeEach(() => {
  verifierModel = 'claude-opus-5-5';
  dbDown = false;
  prLinked = true;
  completeReview.mockClear();
  fallbackJury.mockClear();
  autoCommit.mockReset().mockResolvedValue({});
  holdForHumanReview.mockReset().mockResolvedValue('held');
  fallbackJury.mockReset().mockResolvedValue({ stop: false });
  resetReliefEvidence(true);
});

// Task 1687: a hold stays at the evaluated status (in_progress), which the gate reports.
test('既存 PR があっても、不適格な検証役（Haiku）の判定では完了させず保留する', async () => {
  verifierModel = 'claude-haiku-5-5';
  expect(await resolveVerifyPhaseStatus(params())).toBe('in_progress');
  expect(completeReview).not.toHaveBeenCalled();
  expect(holdForHumanReview).toHaveBeenCalledTimes(1);
  expect(holdForHumanReview.mock.calls[0][0].source).toBe('cli_epilogue');
  expect(holdForHumanReview.mock.calls[0][0].fromStatus).toBe('in_progress');
});

test('既存 PR があっても、実行後に実モデル未報告なら（設定が Opus でも）保留する', async () => {
  verifierModel = null;
  expect(await resolveVerifyPhaseStatus(params())).toBe('in_progress');
  expect(completeReview).not.toHaveBeenCalled();
  expect(holdForHumanReview).toHaveBeenCalledTimes(1);
});

test('既存 PR があっても、記録が読めなければ完了させない', async () => {
  dbDown = true;
  expect(await resolveVerifyPhaseStatus(params())).toBe('in_progress');
  expect(completeReview).not.toHaveBeenCalled();
});

test('PR がない場合も、陪審・commit/PR の前で止める', async () => {
  prLinked = false;
  verifierModel = 'claude-haiku-5-5';
  expect(await resolveVerifyPhaseStatus(params())).toBe('in_progress');
  expect(fallbackJury).not.toHaveBeenCalled();
  expect(autoCommit).not.toHaveBeenCalled();
});

test('適格な検証役なら、既存 PR の再検証はこれまでどおり完了する', async () => {
  expect(await resolveVerifyPhaseStatus(params())).toBe('completed');
  expect(holdForHumanReview).not.toHaveBeenCalled();
});

// Task 1589: Opus implementation, Sonnet verifier — below tier only. The
// epilogue defers the decision until the fallback jury of this diff, then lets
// the measured checks plus that review decide instead of a human.
describe('格が下の検証役（standard）の緩和', () => {
  beforeEach(() => {
    verifierModel = 'claude-sonnet-5-5';
  });

  test('実測7種と差分レビューが揃えば、陪審の後で判定し直して commit/PR へ進める', async () => {
    expect(await resolveVerifyPhaseStatus(params())).toBe('completed');
    expect(fallbackJury).toHaveBeenCalledTimes(1);
    expect(autoCommit).toHaveBeenCalledTimes(1);
    expect(holdForHumanReview).not.toHaveBeenCalled();
  });

  test('coverage がなければ、陪審は走らせるが commit/PR の前で保留する', async () => {
    const m = reliefEvidence.measurement!;
    m.checks = m.checks.filter((c) => c.name !== 'coverage');
    expect(await resolveVerifyPhaseStatus(params())).toBe('in_progress');
    expect(fallbackJury).toHaveBeenCalledTimes(1);
    expect(autoCommit).not.toHaveBeenCalled();
    expect(holdForHumanReview.mock.calls[0][0].reason).toBe('ineligible_verifier');
  });

  test('差分レビューが止めたら判定し直さず、その状態を返す', async () => {
    fallbackJury.mockResolvedValue({ stop: true, phaseStatus: 'in_progress' } as never);
    expect(await resolveVerifyPhaseStatus(params())).toBe('in_progress');
    expect(holdForHumanReview).not.toHaveBeenCalled();
    expect(autoCommit).not.toHaveBeenCalled();
  });

  test('autoCommit 無効でも、実測が揃っていれば進む', async () => {
    autoCommit.mockResolvedValue({
      requested: { autoCommit: false, autoCreatePR: false },
    } as never);
    expect(await resolveVerifyPhaseStatus(params())).toBe('completed');
    expect(holdForHumanReview).not.toHaveBeenCalled();
  });

  test('autoCommit 無効で coverage がなければ止まる', async () => {
    autoCommit.mockResolvedValue({
      requested: { autoCommit: false, autoCreatePR: false },
    } as never);
    const m = reliefEvidence.measurement!;
    m.checks = m.checks.filter((c) => c.name !== 'coverage');
    expect(await resolveVerifyPhaseStatus(params())).toBe('in_progress');
    expect(completeReview).not.toHaveBeenCalled();
  });
});

// Task 1589 plan 12c (表 E の T5): an eligible verifier is judged again after the
// fallback jury too, and only that post-jury judgement records the pass.
describe('適格な検証役の合格の記録は差分レビューの後だけ', () => {
  test('陪審が通れば、判定し直しで合格を1件だけ記録する', async () => {
    expect(await resolveVerifyPhaseStatus(params())).toBe('completed');
    expect(recordedTierVerdicts()).toEqual([
      expect.objectContaining({ proceeded: true, belowTier: false, source: 'cli_epilogue' }),
    ]);
  });

  test('陪審が止めたら判定し直さず、合格を記録しない', async () => {
    fallbackJury.mockResolvedValue({ stop: true, phaseStatus: 'in_progress' } as never);
    expect(await resolveVerifyPhaseStatus(params())).toBe('in_progress');
    expect(recordedTierVerdicts()).toEqual([]);
  });
});
