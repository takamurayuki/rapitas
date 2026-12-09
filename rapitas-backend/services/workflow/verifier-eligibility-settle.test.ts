/**
 * verifier-eligibility-settle テスト
 *
 * 手動実行経路（execute-route）には CLI エピローグがないため、HTTP 保存で先送り
 * した完了判断を、実行後に人間の判断待ちへ確定させることを固定する。先送りがな
 * ければ何もしない（G2 routing1 再レビュー指摘5）。
 */
import { beforeEach, expect, mock, test } from 'bun:test';

mock.module('../../config/logger', () => ({
  createLogger: () => ({ info() {}, warn() {}, error() {}, debug() {} }),
}));

let task: Record<string, unknown> | null = null;
let latest: { cause: string; id: number; createdAt: Date } | null = null;
let resolved: { id: number; createdAt: Date; metadata: string } | null = null;
// Every record shares one instant: only the ids say which came first.
const SAME_MS = new Date('2026-12-07T10:00:00Z');
const DEFERRED_ID = 10;
const resolution = (action: string, id: number) => ({
  id,
  createdAt: SAME_MS,
  metadata: JSON.stringify({ action, holdReason: 'unresolved_dispute' }),
});
let verifierModel: string | null = 'claude-opus-5-5';
let dbDown = false;
mock.module('../../config/database', () => ({
  prisma: {
    task: {
      findUnique: async () => {
        if (dbDown) throw new Error('db down');
        return task;
      },
    },
    workflowTransition: {
      findFirst: async (q: { where: { cause: unknown } }) =>
        q.where.cause === 'adversarial_review_hold_resolved' ? resolved : latest,
    },
    agentExecution: {
      findFirst: async () => ({
        modelName: verifierModel,
        status: 'completed',
        session: { mode: 'workflow-verifier' },
      }),
      findMany: async () => [{ modelName: 'claude-opus-5-5' }],
    },
  },
}));
const holdForHumanReview = mock(
  async (_p: Record<string, unknown>): Promise<'held' | 'cas_lost'> => 'held',
);
mock.module('./review-hold', () => ({ holdForHumanReview }));
mock.module('./transition-recorder', () => ({ recordTransition: async () => undefined }));

const { settleDeferredVerifierEligibility } = await import('./verifier-eligibility-settle');

beforeEach(() => {
  task = { workflowStatus: 'verify_done', status: 'in-progress', haltReason: null };
  latest = { cause: 'verifier_eligibility_deferred', id: DEFERRED_ID, createdAt: SAME_MS };
  resolved = null;
  verifierModel = 'claude-opus-5-5';
  dbDown = false;
  holdForHumanReview.mockReset().mockResolvedValue('held');
});

test('先送りされていて実行後も不適格なら、不適格として保留する', async () => {
  verifierModel = 'claude-haiku-5-5';
  expect(await settleDeferredVerifierEligibility(5, 9)).toBe('held');
  expect(holdForHumanReview.mock.calls[0][0].reason).toBe('ineligible_verifier');
  expect(String(holdForHumanReview.mock.calls[0][0].detail)).toContain('レビュー不可');
});

test('先送りされていて実行後に適格と分かっても、自動では完了させず人間に回す', async () => {
  expect(await settleDeferredVerifierEligibility(5, 9)).toBe('held');
  expect(String(holdForHumanReview.mock.calls[0][0].detail)).toContain('claude-opus-5-5');
  expect(String(holdForHumanReview.mock.calls[0][0].detail)).toContain('未報告');
});

test('先送りの記録がなければ何もしない', async () => {
  latest = { cause: 'file_saved:verify', id: DEFERRED_ID, createdAt: SAME_MS };
  expect(await settleDeferredVerifierEligibility(5, 9)).toBe('none');
  expect(holdForHumanReview).not.toHaveBeenCalled();
});

test('タスクが verify_done を離れていれば何もしない', async () => {
  task = { workflowStatus: 'completed', status: 'done', haltReason: null };
  expect(await settleDeferredVerifierEligibility(5, 9)).toBe('none');
  expect(holdForHumanReview).not.toHaveBeenCalled();
});

test('読み取りに失敗しても例外を投げない', async () => {
  dbDown = true;
  expect(await settleDeferredVerifierEligibility(5, 9)).toBe('error');
});

// Task 1687: a deferral now stays at in_progress (the verify.md was never passed).
test('in_progress に残った先送りも確定させ、保留はその状態のまま書く', async () => {
  task = { workflowStatus: 'in_progress', status: 'in-progress', haltReason: null };
  expect(await settleDeferredVerifierEligibility(5, 9)).toBe('held');
  expect(holdForHumanReview.mock.calls[0][0].fromStatus).toBe('in_progress');
});

test('旧形式の verify_done の先送りは verify_done のまま保留する', async () => {
  expect(await settleDeferredVerifierEligibility(5, 9)).toBe('held');
  expect(holdForHumanReview.mock.calls[0][0].fromStatus).toBe('verify_done');
});

test('同じ保存の審査がまだ走っていれば、終わるまで待ってから確定させる', async () => {
  const { reserveVerifyReview } = await import('./verify-review-pending');
  task = { workflowStatus: 'in_progress', status: 'in-progress', haltReason: null };
  const release = reserveVerifyReview(5)!;
  let settled = false;
  const run = settleDeferredVerifierEligibility(5, 9).then((r) => {
    settled = true;
    return r;
  });
  await new Promise((r) => setTimeout(r, 30));
  expect(settled).toBe(false);
  expect(holdForHumanReview).not.toHaveBeenCalled();
  release();
  expect(await run).toBe('held');
});

test('別の停止理由（保留を含む）が立っていれば上書きしない', async () => {
  task = {
    workflowStatus: 'in_progress',
    status: 'in-progress',
    haltReason: 'awaiting_review_decision',
  };
  expect(await settleDeferredVerifierEligibility(5, 9)).toBe('none');
  expect(holdForHumanReview).not.toHaveBeenCalled();
});

// Task 1845: the override a person gave after the deferral must not be undone.
test('後回しより新しい override があれば再保留しない（同じミリ秒でも id で見分ける）', async () => {
  resolved = resolution('override', DEFERRED_ID + 1);
  expect(await settleDeferredVerifierEligibility(5, 9)).toBe('none');
  expect(holdForHumanReview).not.toHaveBeenCalled();
});

test.each([
  ['後回しより古い override', 'override', DEFERRED_ID - 1],
  ['後回しより新しい accept', 'accept', DEFERRED_ID + 1],
])('%s では従来どおり保留する', async (_label, action, id) => {
  resolved = resolution(action, id);
  expect(await settleDeferredVerifierEligibility(5, 9)).toBe('held');
});

// The write point refuses a hold whose baseline predates a resolution
// (review-hold.verifier-override.test.ts); here: the settle hands it the value
// read BEFORE its review wait.
test('審査待ちの間の override では書かない: 待つ前の解消記録を書き込み点へ渡す', async () => {
  const { reserveVerifyReview } = await import('./verify-review-pending');
  const release = reserveVerifyReview(5)!;
  const run = settleDeferredVerifierEligibility(5, 9);
  await new Promise((r) => setTimeout(r, 30));
  resolved = resolution('accept', DEFERRED_ID + 1);
  release();
  await run;
  expect(holdForHumanReview.mock.calls[0][0].baseline).toEqual({
    readable: true,
    resolvedId: 0,
    action: null,
  });
});
