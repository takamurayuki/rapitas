/**
 * verify-commit-pr.fixture
 *
 * Module mocks, in-memory state and params builder for verify-commit-pr.test.ts.
 * Split from the test file for the file-size limit (task 1669).
 */
import type { Mock } from 'bun:test';
import { beforeEach, mock } from 'bun:test';

// ---- logger mock ----
/** Loosely typed mock so each test can set whatever value its case needs. */
type AsyncMock = Mock<(...args: unknown[]) => Promise<unknown>>;

mock.module('../../../../config/logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }),
}));

// ---- prisma mock with an in-memory workflowStatus for CAS simulation ----
// updateMany honours the `workflowStatus: 'verify_done'` where-clause against
// this shared state, so the FIRST completion flips it and the SECOND gets
// count:0 — the same row-level outcome as two concurrent real requests.
export const dbWorkflowStatus = { current: 'verify_done' };
export const completionRefusal: { current: string | null } = { current: null };
export const updateManyCalls: unknown[] = [];
export const mockUpdateMany = mock(
  (args: { where: { id: number; workflowStatus?: string }; data: Record<string, unknown> }) => {
    updateManyCalls.push(args);
    if (args.where.workflowStatus && args.where.workflowStatus !== dbWorkflowStatus.current) {
      return Promise.resolve({ count: 0 });
    }
    dbWorkflowStatus.current = (args.data.workflowStatus as string) ?? dbWorkflowStatus.current;
    return Promise.resolve({ count: 1 });
  },
) as unknown as AsyncMock;
export const transitionCalls: Array<{ cause: string }> = [];
// The hold and its reason row are written together (task 1669): rows reach this fake as `tx`.
export const mockTransitionFindFirst = mock(async (): Promise<unknown> => null);
export const mockTransitionUpdate = mock(async (_a: unknown) => ({}));
export const mockPrisma = {
  $transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(mockPrisma),
  workflowTransition: {
    findFirst: mockTransitionFindFirst,
    update: mockTransitionUpdate,
    create: async ({ data }: { data: { cause: string; metadata: string } }) => {
      transitionCalls.push(data);
      return data;
    },
  },
  task: {
    updateMany: mockUpdateMany,
    update: mock(() => Promise.resolve({})),
    findUnique: mock(() => Promise.resolve({ githubPrId: null, updatedAt: new Date(0) })),
  },
  gitHubPullRequest: { findFirst: mock(() => Promise.resolve(null)) },
  agentSession: { findFirst: mock(() => Promise.resolve(null)) },
};
mock.module('../../../../config', () => ({ prisma: mockPrisma }));
mock.module('../../../../config/database', () => ({ prisma: mockPrisma }));

// ---- transition-recorder mock (the duplicate-detection target) ----
export const mockRecordTransition = mock((args: { cause: string }) => {
  transitionCalls.push(args);
  return Promise.resolve();
}) as unknown as AsyncMock;
mock.module('../../../../services/workflow/transition-recorder', () => ({
  recordTransition: mockRecordTransition,
}));

// Atomic DB behavior is covered with real SQLite in requirement-replan-commit.test.ts.
mock.module('../../../../services/workflow/requirement-replan-commit', () => ({
  assertReviewedTaskCurrent: async () => undefined,
  completeReviewedTask: async (_db: unknown, _receipt: unknown, completion: { cause: string }) => {
    if (completionRefusal.current) return { committed: false, reason: completionRefusal.current };
    if (dbWorkflowStatus.current === 'completed')
      return { committed: false, reason: 'already_completed' };
    dbWorkflowStatus.current = 'completed';
    transitionCalls.push({ cause: completion.cause });
    return { committed: true, reason: completion.cause };
  },
}));

// ---- workflow-auto-commit mock ----
// Drives the no-change branch: PR requested but not produced, zero-diff commit.
export const autoCommitPRResultFixture: { current: Record<string, unknown> } = { current: {} };
mock.module('../../workflow-auto-commit', () => ({
  performAutoCommitAndPR: mock(() => Promise.resolve(autoCommitPRResultFixture.current)),
  isNoChangeCompletion: () => true,
}));

// ---- remaining collaborators (not exercised by these paths) ----
mock.module('../../../../services/workflow/automation-policy', () => ({
  resolveLandingMode: () => 'none',
  // task 948: mirror this named export — bun mock.module is process-global,
  // and a full-module mock missing it breaks any later test in the same run
  // that imports the real automation-policy export.
  isStagedCompletionEnabled: () =>
    process.env.RAPITAS_STAGED_COMPLETION !== 'false' &&
    process.env.RAPITAS_STAGED_COMPLETION !== '0',
}));
// The real completion-gate.ts pulls in diff-structured.ts → ai-client/index.ts,
// which imports createLogger from '../../config' — a module this file mocks
// down to just { prisma }. Mock shouldDeferCompletionForCi directly (mirroring
// its real logic under the default staged-completion-enabled state) instead
// of loading that whole chain, same as verify-commit-pr-pipeline.test.ts.
mock.module('../../../../services/workflow/completion-gate', () => ({
  shouldDeferCompletionForCi: (landingMode: string) =>
    landingMode === 'merge' || landingMode === 'pr',
}));
mock.module('../../../../services/workflow/verify-completion-inflight', () => ({
  registerVerifyCompletion: () => {},
}));
mock.module('./shared', () => ({
  markLatestExecutionFailed: mock(() => Promise.resolve()),
}));
mock.module('./verify-commit-pr-gate-blocked', () => ({
  handleVerifyGateBlocked: mock(() => Promise.resolve({})),
}));
export const sideEffectsCalls: number[] = [];
mock.module('./verify-commit-pr-side-effects', () => ({
  runVerifyCompletionSideEffects: (taskId: number) => {
    sideEffectsCalls.push(taskId);
  },
}));

export const prVerdictFixture = {
  current: { dirty: false, state: 'CLEAN' as string | null },
};
export const prVerdictCalls: Array<{ taskId: number; prNumber: number }> = [];
mock.module('./conflict-pr-merge-state', () => ({
  readConflictPrVerdict: (taskId: number, prNumber: number) => {
    prVerdictCalls.push({ taskId, prNumber });
    return Promise.resolve(prVerdictFixture.current);
  },
}));
export const repairFixture: {
  current: {
    bounced: boolean;
    newStatus?: string;
    attempt?: number;
    stale?: boolean;
    cutoffRecorded?: boolean;
  };
} = { current: { bounced: true, newStatus: 'plan_approved', attempt: 1 } };
export const repairCalls: Array<{ reason: string }> = [];
mock.module('../../../../services/workflow/verify-self-repair', () => ({
  attemptVerifyRepair: (_taskId: number, _status: string | null, reason: string) => {
    repairCalls.push({ reason });
    return Promise.resolve(repairFixture.current);
  },
}));
// Required-merge gate (task 895). Default false so the CAS suites above keep
// exercising the completion path unchanged.
export const awaitingRequiredMerge = { current: false };
mock.module('../../../../services/workflow/verify-settle-artifact-recovery', () => ({
  isAwaitingRequiredMerge: () => Promise.resolve(awaitingRequiredMerge.current),
}));
export const mockHoldForRequiredMerge = mock(() => Promise.resolve(true));
mock.module('../../../../services/workflow/required-merge-hold', () => ({
  holdForRequiredMerge: mockHoldForRequiredMerge,
  AWAITING_REQUIRED_MERGE_CAUSE: 'verify_awaiting_required_merge',
}));

// Without a mock the diff decides (#2056); these tasks change no screen file.
mock.module('../../../../services/workflow/screen-mock/screen-diff-check', () => ({
  checkScreenDiff: async () => ({ kind: 'none' }),
}));

export const { runVerifyCommitPrCompletion } = await import('./verify-commit-pr');

/** Builds the params for one completion invocation. / 1回分の完了処理パラメータを組み立てる。 */
export function buildParams(
  overrides: Partial<Parameters<typeof runVerifyCommitPrCompletion>[0]> = {},
) {
  return {
    taskId: 594,
    completionReceipt: {
      taskId: 594,
      executionId: null,
      evaluatedUpdatedAt: new Date(),
      review: {
        snapshotDigest: 'test',
        durationMs: 1,
        tokensUsed: 1,
        modelName: null,
        verdict: { kind: 'no_mismatch' as const, reason: 'test' },
      },
    },
    fileType: 'verify' as const,
    newStatus: 'verify_done',
    verifyGateBlocked: false,
    staleVerifyRequest: false,
    isConflictResolutionTask: false,
    conflictTask: null,
    savedContent: '# 検証結果',
    preferredBaseBranchForVerify: null,
    ...overrides,
  };
}

beforeEach(() => {
  completionRefusal.current = null;
  awaitingRequiredMerge.current = false;
  mockHoldForRequiredMerge.mockClear();
  dbWorkflowStatus.current = 'verify_done';
  updateManyCalls.length = 0;
  transitionCalls.length = 0;
  sideEffectsCalls.length = 0;
  mockRecordTransition.mockClear();
  prVerdictFixture.current = { dirty: false, state: 'CLEAN' };
  prVerdictCalls.length = 0;
  repairFixture.current = { bounced: true, newStatus: 'plan_approved', attempt: 1 };
  repairCalls.length = 0;
  mockPrisma.task.update.mockClear();
  autoCommitPRResultFixture.current = {
    requested: { autoCommit: true, autoCreatePR: true, autoMergePR: false },
    autoCommitResult: { success: true, filesChanged: 0 },
    autoPRResult: { success: false, error: 'nothing to compare' },
  };
});
