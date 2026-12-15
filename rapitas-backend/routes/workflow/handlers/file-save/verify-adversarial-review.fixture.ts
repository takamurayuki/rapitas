/**
 * verify-adversarial-review テスト
 *
 * task 710: 非収束カットオフ時の `adversarial_review_failed` 二重記録防止を
 * `repair.cutoffRecorded`（attemptVerifyRepair 呼び出し自身が返す帯域内シグナル）
 * で検証する。task 674/705 で導入された DB 読み取りガード
 * (wasNonConvergenceCutoffJustRecorded) は task 715 で同一事象が再発した実測が
 * あり単独では不十分 — このテストは DB 読み取りガードがすり抜けるケース
 * （false を返す）を模擬しても、cutoffRecorded フラグ単体で冗長な
 * recordTransition を止めることを実証する。ブロック処理・実行失敗マークは
 * cutoffRecorded の値に関わらず従来どおり実行されることも検証する。
 */
import { mock } from 'bun:test';

const warnCalls: Array<[unknown, string]> = [];
mock.module('../../../../config/logger', () => ({
  createLogger: () => ({
    info: () => {},
    warn: (fields: unknown, msg: string) => {
      warnCalls.push([fields, msg]);
    },
    error: () => {},
    debug: () => {},
  }),
}));

const mockFindUnique = mock(
  async (): Promise<{ workflowStatus: string; updatedAt?: Date }> => ({
    workflowStatus: 'in_progress',
    updatedAt: new Date(0),
  }),
);
const mockTaskUpdate = mock(() => Promise.resolve({}));
const mockUpdateMany = mock(() => Promise.resolve({ count: 1 }));
// verify.md's sha256 as stored; mutable so a test can re-save mid-review.
const state: { storedVerifySha: string | null } = { storedVerifySha: null };
// The hold and its reason row are written together (task 1669): rows reach this fake as `tx`.
const mockTransitionFindFirst = mock(async (): Promise<unknown> => null);
const mockTransitionUpdate = mock(async (_a: unknown) => ({}));
const mockPrisma = {
  $transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(mockPrisma),
  workflowTransition: {
    findFirst: mockTransitionFindFirst,
    update: mockTransitionUpdate,
    create: async ({ data }: { data: { cause: string } }) => {
      transitionCalls.push(data);
      return data;
    },
  },
  task: { findUnique: mockFindUnique, update: mockTaskUpdate, updateMany: mockUpdateMany },
  agentSession: { findFirst: mock(() => Promise.resolve({ worktreePath: '/wt/1' })) },
  workflowFile: {
    findFirst: mock(() =>
      Promise.resolve(state.storedVerifySha ? { sha256: state.storedVerifySha } : null),
    ),
  },
};
mock.module('../../../../config', () => ({ prisma: mockPrisma }));
mock.module('../../../../config/database', () => ({ prisma: mockPrisma }));

const appendedEvents: Array<{ eventType: string; payload: Record<string, unknown> }> = [];
mock.module('../../../../services/memory/timeline', () => ({
  appendEvent: mock(async (e: { eventType: string; payload: Record<string, unknown> }) => {
    appendedEvents.push(e);
    return { id: appendedEvents.length };
  }),
  queryEvents: mock(async () => ({ events: [], total: 0 })),
}));
const completionRecords = () =>
  appendedEvents
    .filter((e) => e.eventType === 'adversarial_review_gate_completed')
    .map((e) => e.payload);

const transitionCalls: Array<{ cause: string }> = [];
const mockRecordTransition = mock((args: { cause: string }) => {
  transitionCalls.push(args);
  return Promise.resolve();
});
mock.module('../../../../services/workflow/transition-recorder', () => ({
  recordTransition: mockRecordTransition,
}));

const mockMarkLatestExecutionFailed = mock(() => Promise.resolve());
// The DB-read guard is forced to `false` throughout — simulating the task 715
// recurrence where this guard alone failed to catch the duplicate — so every
// test here isolates whether `repair.cutoffRecorded` alone stops the record.
const mockWasNonConvergenceCutoffJustRecorded = mock(() => Promise.resolve(false));
mock.module('./shared', () => ({
  markLatestExecutionFailed: mockMarkLatestExecutionFailed,
  wasNonConvergenceCutoffJustRecorded: mockWasNonConvergenceCutoffJustRecorded,
}));

const mockReviewDiffAdversarially = mock(
  async (): Promise<{
    verdict: string;
    severity: number;
    reasons: string[];
    diffFingerprint?: string;
    unknownReason?: string;
    unavailableRisk?: unknown;
  }> => ({ verdict: 'fail', severity: 92, reasons: ['実装が空'] }),
);
mock.module('../../../../services/agents/verification/adversarial-diff-review', () => ({
  reviewDiffAdversarially: mockReviewDiffAdversarially,
}));

const mockTryRecover = mock(() =>
  Promise.resolve({ recovered: false, reason: 'no_offending_files' }),
);
mock.module('../../../../services/workflow/worktree-rebuild-recovery', () => ({
  tryRecoverFromHistoryContamination: mockTryRecover,
  notifyRecoveryFallbackBlocked: mock(() => Promise.resolve()),
}));

const mockAttemptVerifyRepair = mock(
  async (): Promise<{ bounced: boolean; cutoffRecorded?: boolean }> => ({ bounced: false }),
);
mock.module('../../../../services/workflow/verify-self-repair', () => ({
  attemptVerifyRepair: mockAttemptVerifyRepair,
}));

// The DB jury lock (design 4.5.1) is covered on real SQLite in
// services/workflow/jury-review-run.test.ts; here it is granted and nothing drifts.
const { fakeJuryRunModule, fakeJuryRunState } =
  await import('../../../../services/workflow/jury-review-run.test-helpers');
const juryRun = fakeJuryRunState(() => state.storedVerifySha);
mock.module('../../../../services/workflow/jury-review-run', () => fakeJuryRunModule(juryRun));
const { runAdversarialDiffReview } = await import('./verify-adversarial-review');

function buildParams() {
  return {
    taskId: 715,
    fileType: 'verify' as const,
    newStatus: 'verify_done',
    verifyGateBlocked: false,
    isConflictResolutionTask: false,
    savedContent: 'verify body',
    preferredBaseBranchForVerify: null,
  };
}

export {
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
};
