/**
 * verify-post-save-pipeline.tier-relief テスト
 *
 * task 1589: 完了ゲートが「格が下の検証役」を持ち越した（reliefPending）とき、
 * パイプラインは差分レビューの後に適格性を判定し直し、その結果が ok のとき
 * だけ commit/PR へ進めることを固定する。差分レビューが止めた回は判定し直さ
 * ない。判定し直しの結果が ok 以外なら、commit/PR には verifyGateBlocked:true
 * を渡す。
 *
 * 計画の改訂（項目12）: 適格な検証役でも、差分レビューが止めなかった後に
 * `reliefMode:'evaluate'` で1回判定し直す（合格の記録はこの時点だけで書く）。
 * 先送り・古い保存・差分レビューが止めた回は判定し直さない（表 E の T5）。
 * 受領情報（completionReceipt）が commit/PR まで届くことも、ここで確かめる。
 *
 * task 1687: 判定し直しが ok のときだけ in_progress → verify_done へ進め
 * （advanceReviewedVerify）、commit/PR には進めた後の受領情報を渡す。
 */
import { beforeEach, expect, mock, test } from 'bun:test';
import type { CompletionReviewReceipt } from '../../../../services/workflow/requirement-replan-commit';

mock.module('../../../../config/logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }),
}));
mock.module('../../../../services/memory/timeline', () => ({
  appendEvent: async () => ({ id: 1 }),
}));

let gateOutcome = {
  verifyGateBlocked: false,
  completionDeferred: false,
  reliefPending: true,
  conflictTask: { title: 'task', githubPrId: null },
  isConflictResolutionTask: false,
  preferredBaseBranchForVerify: 'develop',
};
let reviewBlocked = false;
let reviewStale = false;
const order: string[] = [];
const gateMock = mock(async (_p: unknown) => {
  order.push('gate');
  return gateOutcome;
});
const reviewMock = mock(async (_p: unknown) => {
  order.push('review');
  return {
    newStatus: 'verify_done',
    verifyGateBlocked: reviewBlocked,
    staleVerifyRequest: reviewStale,
  };
});
const commitPrMock = mock(async (_p: { verifyGateBlocked: boolean }) => {
  order.push('commit');
  return { newStatus: 'verify_done', taskMarkedDone: false, autoCommitPRResult: {} };
});
mock.module('./verify-completion-gate', () => ({ runVerifyCompletionGate: gateMock }));
mock.module('./verify-adversarial-review', () => ({ runAdversarialDiffReview: reviewMock }));
mock.module('./verify-commit-pr', () => ({ runVerifyCommitPrCompletion: commitPrMock }));

let reliefOutcome: 'ok' | 'held' = 'ok';
const holdIfVerifierIneligible = mock(async (_p: Record<string, unknown>) => {
  order.push('relief');
  return { outcome: reliefOutcome, judgement: { status: 'ineligible' } };
});
mock.module('../../../../services/workflow/verifier-eligibility', () => ({
  holdIfVerifierIneligible,
  VERIFIER_ELIGIBILITY_DEFERRED_CAUSE: 'verifier_eligibility_deferred',
  VERIFIER_ELIGIBILITY_SETTLED_CAUSE: 'verifier_eligibility_settled',
}));

// Task 1687: the advance after a passed review returns the receipt of the new version.
const advanced = (r: CompletionReviewReceipt) => ({ ...r, evaluatedUpdatedAt: new Date(9_000) });
const advanceReviewedVerify = mock(async (_db: unknown, r: CompletionReviewReceipt) => {
  order.push('advance');
  return advanced(r);
});
mock.module('../../../../services/workflow/requirement-replan-commit', () => ({
  advanceReviewedVerify,
}));
mock.module('../../../../services/workflow/publish/override/resolution-baseline', () => ({
  readResolutionBaseline: async () => ({ readable: true, resolvedId: 0, action: null }),
}));
mock.module('../../../../services/workflow/transition-recorder', () => ({
  recordTransition: async () => {},
}));
mock.module('../../../../config', () => ({
  prisma: {
    task: {
      findUnique: async () => ({ status: 'in-progress', haltReason: 'awaiting_review_decision' }),
    },
  },
}));

const { runVerifyPostSaveAutomation } = await import('./verify-post-save-pipeline');
const { resetVerifyCompletionRegistry } =
  await import('../../../../services/workflow/verify-completion-inflight');

const RECEIPT = {
  taskId: 1589,
  executionId: null,
  evaluatedUpdatedAt: new Date(1_000),
  review: {
    snapshotDigest: 'd',
    durationMs: 1,
    tokensUsed: 0,
    modelName: null,
    verdict: { kind: 'no_mismatch', reason: 'ok' },
  },
} satisfies CompletionReviewReceipt;

const run = (completionReceipt: CompletionReviewReceipt = RECEIPT) =>
  runVerifyPostSaveAutomation({
    taskId: 1589,
    fileType: 'verify',
    newStatus: 'verify_done',
    savedContent: '# 検証結果',
    completionReceipt,
  });

beforeEach(() => {
  resetVerifyCompletionRegistry();
  gateOutcome = { ...gateOutcome, reliefPending: true, completionDeferred: false };
  reviewBlocked = false;
  reviewStale = false;
  reliefOutcome = 'ok';
  order.length = 0;
  holdIfVerifierIneligible.mockClear();
  commitPrMock.mockClear();
  advanceReviewedVerify.mockClear();
});

test('持ち越し → 差分レビュー合格 → 判定し直して ok なら commit/PR へ進める', async () => {
  await run();
  expect(order).toEqual(['gate', 'review', 'relief', 'advance', 'commit']);
  expect(holdIfVerifierIneligible.mock.calls[0][0]).toMatchObject({
    taskId: 1589,
    // Task 1687: a hold from this re-judgement stays where the review runs.
    fromStatus: 'in_progress',
    source: 'http_save',
    phase: 'in_run',
  });
  // The re-judgement evaluates relief now; it must not ask to defer again.
  expect(holdIfVerifierIneligible.mock.calls[0][0].reliefMode).toBe('evaluate');
  expect(commitPrMock.mock.calls[0][0].verifyGateBlocked).toBe(false);
});

test('判定し直しで条件が欠けていれば（held）、commit/PR を止める', async () => {
  reliefOutcome = 'held';
  const out = await run();
  expect(commitPrMock.mock.calls[0][0].verifyGateBlocked).toBe(true);
  // Task 1687: not a pass — no advance to verify_done.
  expect(advanceReviewedVerify).not.toHaveBeenCalled();
  expect(out.reviewOutcome).toBe('held');
});

test('差分レビューが止めた回は判定し直さない', async () => {
  reviewBlocked = true;
  await run();
  expect(holdIfVerifierIneligible).not.toHaveBeenCalled();
  expect(commitPrMock.mock.calls[0][0].verifyGateBlocked).toBe(true);
});

test('T5: 適格な検証役でも、差分レビューが止めなければ evaluate で1回判定し直す', async () => {
  gateOutcome = { ...gateOutcome, reliefPending: false };
  await run();
  expect(order).toEqual(['gate', 'review', 'relief', 'advance', 'commit']);
  expect(holdIfVerifierIneligible).toHaveBeenCalledTimes(1);
  expect(holdIfVerifierIneligible.mock.calls[0][0].reliefMode).toBe('evaluate');
  expect(commitPrMock.mock.calls[0][0].verifyGateBlocked).toBe(false);
});

test('T5: 適格でも差分レビューが止めた回は判定し直さない', async () => {
  gateOutcome = { ...gateOutcome, reliefPending: false };
  reviewBlocked = true;
  await run();
  expect(holdIfVerifierIneligible).not.toHaveBeenCalled();
});

test('モデル未報告で先送りした回と、古い保存は判定し直さない', async () => {
  gateOutcome = { ...gateOutcome, reliefPending: false, completionDeferred: true };
  await run();
  expect(holdIfVerifierIneligible).not.toHaveBeenCalled();
  expect(commitPrMock.mock.calls[0][0].verifyGateBlocked).toBe(true);
  gateOutcome = { ...gateOutcome, completionDeferred: false };
  reviewStale = true;
  await run();
  expect(holdIfVerifierIneligible).not.toHaveBeenCalled();
});

test('受領情報を非同期の審査をまたいで commit/PR まで保つ', async () => {
  const receipt = {
    taskId: 700,
    executionId: 8,
    evaluatedUpdatedAt: new Date(),
    review: {
      snapshotDigest: 'test',
      durationMs: 1,
      tokensUsed: 2,
      modelName: null,
      verdict: { kind: 'no_mismatch', reason: 'test' },
    },
  } satisfies CompletionReviewReceipt;
  await run(receipt);
  expect(gateMock).toHaveBeenCalledWith(expect.objectContaining({ completionReceipt: receipt }));
  // Task 1687: commit/PR gets the receipt of the version the advance wrote.
  expect(advanceReviewedVerify.mock.calls[0][1]).toBe(receipt);
  expect(commitPrMock).toHaveBeenCalledWith(
    expect.objectContaining({ completionReceipt: advanced(receipt) }),
  );
});
