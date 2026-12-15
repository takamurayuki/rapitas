/**
 * status-transition.fixture
 *
 * Module mocks and params builder for status-transition.test.ts.
 * Split from the test file for the file-size limit (task 1669).
 */
import type { Mock } from 'bun:test';
import { mock } from 'bun:test';

/** Loosely typed mock so each test can set whatever value its case needs. */
type AsyncMock = Mock<(...args: unknown[]) => Promise<unknown>>;

mock.module('../../../../config/logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }),
}));

export const mockTaskUpdate = mock(() => Promise.resolve({})) as unknown as AsyncMock;
// Task 1687: a passing verify.md enters the review with a CAS to in_progress.
export const mockTaskUpdateMany = mock(async (_a: unknown) => ({ count: 1 }));
export const mockWorkflowTransitionFindFirst = mock(() =>
  Promise.resolve(null),
) as unknown as AsyncMock;
// The hold and its reason row are written together (task 1669): rows reach this fake as `tx`.
export const mockTransitionCreate = mock(async ({ data }: { data: { cause: string } }) => {
  transitionCalls.push(data);
  return data;
});
export const mockTransitionUpdate = mock(async (_a: unknown) => ({}));
export const mockPrisma = {
  $transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(mockPrisma),
  task: {
    update: mockTaskUpdate,
    updateMany: mockTaskUpdateMany,
    findUnique: mock(() =>
      Promise.resolve({ githubPrId: null as number | null, updatedAt: new Date(0) }),
    ),
  },
  workflowTransition: {
    findFirst: mockWorkflowTransitionFindFirst,
    create: mockTransitionCreate,
    update: mockTransitionUpdate,
  },
};
mock.module('../../../../config', () => ({ prisma: mockPrisma }));
mock.module('../../../../config/database', () => ({ prisma: mockPrisma }));

mock.module('../../../../services/workflow/completion-gate', () => ({
  researchConcludesNoChange: () => false,
}));

export const transitionCalls: Array<{ cause: string }> = [];
export const mockRecordTransition = mock((args: { cause: string }) => {
  transitionCalls.push(args);
  return Promise.resolve();
}) as unknown as AsyncMock;
mock.module('../../../../services/workflow/transition-recorder', () => ({
  recordTransition: mockRecordTransition,
}));

mock.module('../../../../services/workflow/workflow-invariants', () => ({
  checkWorkflowInvariants: mock(() => Promise.resolve([])),
}));

export const mockMarkLatestExecutionFailed = mock(() => Promise.resolve()) as unknown as AsyncMock;
// The DB-read guard is forced to `false` throughout — simulating the task 715
// recurrence where this guard alone failed to catch the duplicate — so every
// test here isolates whether `repair.cutoffRecorded` alone stops the record.
export const mockWasNonConvergenceCutoffJustRecorded = mock(() =>
  Promise.resolve(false),
) as unknown as AsyncMock;
mock.module('./shared', () => ({
  markLatestExecutionFailed: mockMarkLatestExecutionFailed,
  wasNonConvergenceCutoffJustRecorded: mockWasNonConvergenceCutoffJustRecorded,
}));

export const mockValidateVerify = mock(() => ({
  ok: false,
  missingSections: [],
  severity: 80,
  summary: 'verify.md self-contradicts',
}));
mock.module('../../../../services/workflow/phase-output-validator', () => ({
  validateVerify: mockValidateVerify,
}));

export const mockAttemptVerifyRepair = mock(() =>
  Promise.resolve({ bounced: false }),
) as unknown as AsyncMock;
export const mockRequirementReplan = mock(
  async (): Promise<{
    committed: boolean;
    reason: string;
    completionReceipt?: { taskId: number; evaluatedUpdatedAt: Date };
  }> => ({ committed: false, reason: 'no_mismatch' }),
);
export const advanceVerify = mock(async (_db: unknown, receipt: unknown) => receipt);
export const assertVerify = mock(async (_db: unknown, _receipt: unknown) => {});
mock.module('../../../../services/workflow/requirement-replan-commit', () => ({
  advanceReviewedVerify: advanceVerify,
  assertReviewedTaskCurrent: assertVerify,
}));
mock.module('../../../../services/workflow/requirement-replan-service', () => ({
  attemptRequirementReplan: mockRequirementReplan,
}));
mock.module('../../../../services/workflow/verify-self-repair', () => ({
  attemptVerifyRepair: mockAttemptVerifyRepair,
}));

export const { computeAndApplyStatusTransition } = await import('./status-transition');
export const { RequirementReplanHeldError } = await import('../../../../middleware/error-handler');

export function buildParams() {
  return {
    taskId: 715,
    fileType: 'verify' as const,
    currentStatus: 'in_progress',
    savedContent: 'verify body',
  };
}
