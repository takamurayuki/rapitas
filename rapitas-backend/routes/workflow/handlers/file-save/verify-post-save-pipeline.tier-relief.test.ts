/**
 * verify-post-save-pipeline.tier-relief テスト
 *
 * task 1589: 完了ゲートが「格が下の検証役」を持ち越した（reliefPending）とき、
 * パイプラインは差分レビューの後に適格性を判定し直し、その結果が ok のとき
 * だけ commit/PR へ進めることを固定する。差分レビューが止めた回は判定し直さ
 * ない。判定し直しの結果が ok 以外なら、commit/PR には verifyGateBlocked:true
 * を渡す。
 */
import { beforeEach, expect, mock, test } from 'bun:test';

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
const order: string[] = [];
const gateMock = mock(async (_p: unknown) => {
  order.push('gate');
  return gateOutcome;
});
const reviewMock = mock(async (_p: unknown) => {
  order.push('review');
  return { newStatus: 'verify_done', verifyGateBlocked: reviewBlocked, staleVerifyRequest: false };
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

const { runVerifyPostSaveAutomation } = await import('./verify-post-save-pipeline');
const { resetVerifyCompletionRegistry } =
  await import('../../../../services/workflow/verify-completion-inflight');

const run = () =>
  runVerifyPostSaveAutomation({
    taskId: 1589,
    fileType: 'verify',
    newStatus: 'verify_done',
    savedContent: '# 検証結果',
  });

beforeEach(() => {
  resetVerifyCompletionRegistry();
  gateOutcome = { ...gateOutcome, reliefPending: true };
  reviewBlocked = false;
  reliefOutcome = 'ok';
  order.length = 0;
  holdIfVerifierIneligible.mockClear();
  commitPrMock.mockClear();
});

test('持ち越し → 差分レビュー合格 → 判定し直して ok なら commit/PR へ進める', async () => {
  await run();
  expect(order).toEqual(['gate', 'review', 'relief', 'commit']);
  expect(holdIfVerifierIneligible.mock.calls[0][0]).toMatchObject({
    taskId: 1589,
    source: 'http_save',
    phase: 'in_run',
  });
  // The re-judgement evaluates relief now; it must not ask to defer again.
  expect(holdIfVerifierIneligible.mock.calls[0][0].reliefMode).toBeUndefined();
  expect(commitPrMock.mock.calls[0][0].verifyGateBlocked).toBe(false);
});

test('判定し直しで条件が欠けていれば（held）、commit/PR を止める', async () => {
  reliefOutcome = 'held';
  await run();
  expect(commitPrMock.mock.calls[0][0].verifyGateBlocked).toBe(true);
});

test('差分レビューが止めた回は判定し直さない', async () => {
  reviewBlocked = true;
  await run();
  expect(holdIfVerifierIneligible).not.toHaveBeenCalled();
  expect(commitPrMock.mock.calls[0][0].verifyGateBlocked).toBe(true);
});

test('持ち越していなければ判定し直さない', async () => {
  gateOutcome = { ...gateOutcome, reliefPending: false };
  await run();
  expect(holdIfVerifierIneligible).not.toHaveBeenCalled();
  expect(commitPrMock.mock.calls[0][0].verifyGateBlocked).toBe(false);
});
