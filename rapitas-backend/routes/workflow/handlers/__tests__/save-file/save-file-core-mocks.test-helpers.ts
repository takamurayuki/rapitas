/**
 * save-file-core-mocks.test-helpers
 *
 * Shared `mock.module` registrations for the handleSaveFile tests: logger
 * capture, prisma, jury lock, requirement replan and error classes.
 * Service-level mocks live in save-file-service-mocks.test-helpers.
 */
import { mock } from 'bun:test';

// NOTE: Must stay above every mock.module call. The handler graph has to link
// against the REAL modules first, so that each mock below only overrides the
// exports it lists and the rest stay real. Registering the mocks first fails with
// "Export named ... not found", because the factories are deliberately partial.
await import('../../workflow-handlers-files');

/** Mutable per-test behaviour; reset by resetSaveFileMocks. */
export const state: {
  /** Existing research.md content served to the re-run fast-forward check. */
  existingResearchContent: string | null;
  /** Reason string that makes assertReviewedTaskCurrent throw a held error (task #1041). */
  assertReviewedTaskCurrentHeldReason: string | null;
  completionExecutionId: number | null;
} = {
  existingResearchContent: null,
  assertReviewedTaskCurrentHeldReason: null,
  completionExecutionId: null,
};

// ---- warn/error capture ----
export const warnCalls: unknown[][] = [];
export const errorCalls: unknown[][] = [];
mock.module('../../../../../config/logger', () => ({
  createLogger: () => ({
    info: () => {},
    error: (...args: unknown[]) => {
      errorCalls.push(args);
    },
    warn: (...args: unknown[]) => {
      warnCalls.push(args);
    },
    debug: () => {},
  }),
}));

// ---- prisma mock ----
export const mockFindUnique = mock((_args?: unknown) => Promise.resolve<unknown>(null));
export const mockFindMany = mock(() => Promise.resolve<unknown[]>([]));
export const mockUpdate = mock((_args?: unknown) => Promise.resolve({}));
export const mockUpdateMany = mock(() => Promise.resolve({ count: 1 }));
export const mockExecutionUpdateMany = mock((_args: unknown) => Promise.resolve({ count: 1 }));
export const mockFindFirst = mock(() => Promise.resolve<unknown>(null));
const mockCreate = mock(() => Promise.resolve({}));
export const mockWorkflowTransitionFindFirst = mock(() => Promise.resolve<unknown>(null));
// A reasoned hold writes its row through the transaction client, not transition-recorder.
export const mockTransitionCreate = mock((_args: unknown) => Promise.resolve({}));
export const mockTransitionUpdate = mock((_args: unknown) => Promise.resolve({}));
/** The blocked writer's revision read: it must not consume a test's queued findUnique values. */
const isRevisionRead = (select?: Record<string, unknown>) =>
  !!select?.updatedAt &&
  Object.keys(select).every((k) => /^(updatedAt|status|workflowStatus)$/.test(k));
/** The report-declaration read (task 1866): these tasks are undeclared; same reason as below. */
const isDeclarationRead = (select?: Record<string, unknown>) => !!select?.deliverable;
export const mockPrisma = {
  $transaction: async (fn: (tx: unknown) => Promise<unknown>): Promise<unknown> => fn(mockPrisma),
  task: {
    findUnique: (args: { select?: Record<string, unknown> }) =>
      isDeclarationRead(args.select)
        ? Promise.resolve({ deliverable: null, parentId: null })
        : isRevisionRead(args.select)
          ? Promise.resolve({
              updatedAt: new Date(0),
              status: 'in-progress',
              workflowStatus: 'in_progress',
            })
          : mockFindUnique(args),
    findMany: mockFindMany,
    update: mockUpdate,
    updateMany: mockUpdateMany,
  },
  agentSession: { findFirst: mockFindFirst, update: mockUpdate },
  agentExecution: { update: mockUpdate, updateMany: mockExecutionUpdateMany },
  activityLog: { create: mockCreate },
  // Used by the verify→complete PR gate to detect an already-existing PR.
  gitHubPullRequest: { findFirst: mock(() => Promise.resolve<unknown>(null)) },
  // Used by the validateVerify false-negative guard (priorVerifyPass check)
  // AND wasNonConvergenceCutoffJustRecorded (file-save/shared.ts) — both read
  // the latest WorkflowTransition row for the task.
  workflowTransition: {
    findFirst: mockWorkflowTransitionFindFirst,
    create: mockTransitionCreate,
    update: mockTransitionUpdate,
  },
  // Fallback source in resolvePreferredBaseBranch (task-resolver.ts) when the
  // task's theme has no defaultBranch — reached whenever mockFindUnique
  // resolves a task without a `theme` field for this test.
  agentExecutionConfig: { findUnique: mock(() => Promise.resolve(null)) },
};
mock.module('../../../../../config', () => ({ prisma: mockPrisma }));
// The DB jury lock (design 4.5.1) is covered on real SQLite in
// services/workflow/jury-review-run.test.ts; here it is granted and nothing drifts.
const { fakeJuryRunModule, fakeJuryRunState } =
  await import('../../../../../services/workflow/jury-review-run.test-helpers');
mock.module('../../../../../services/workflow/jury-review-run', () =>
  fakeJuryRunModule(fakeJuryRunState(() => null)),
);
mock.module('../../../../../config/database', () => ({
  ensureDatabaseConnection: () => Promise.resolve(),
  prisma: mockPrisma,
}));

// ---- error classes ----
// One class instance shared by the error-handler mock and the replan-commit mock,
// so `toBeInstanceOf` holds for the held-state test.
class RequirementReplanHeldError extends Error {
  constructor(reason: string) {
    super(`Requirement replan review held: ${reason}`);
    this.name = 'RequirementReplanHeldError';
  }
}

// Handler tests exercise downstream gates after a successful review. Atomic
// receipt/version/stop checks are exercised against SQLite in replan-commit tests.
mock.module('../../../../../services/workflow/requirement-replan-service', () => ({
  attemptRequirementReplan: async (_db: unknown, taskId: number) => ({
    committed: false,
    reason: 'no_mismatch',
    completionReceipt: {
      taskId,
      executionId: state.completionExecutionId,
      evaluatedUpdatedAt: new Date(0),
    },
  }),
}));
// A test sets the held reason to mirror a concurrent-update hold (task #1041).
mock.module('../../../../../services/workflow/requirement-replan-commit', () => ({
  assertReviewedTaskCurrent: async () => {
    if (state.assertReviewedTaskCurrentHeldReason) {
      throw new RequirementReplanHeldError(state.assertReviewedTaskCurrentHeldReason);
    }
  },
  advanceReviewedVerify: async (_db: unknown, receipt: { taskId: number }) => {
    await mockUpdate({ where: { id: receipt.taskId }, data: { workflowStatus: 'verify_done' } });
    return receipt;
  },
  completeReviewedTask: async (_db: unknown, receipt: { taskId: number }) => {
    await mockUpdate({
      where: { id: receipt.taskId },
      data: {
        workflowStatus: 'completed',
        status: 'done',
        completedAt: new Date(),
        updatedAt: new Date(),
      },
    });
    return { committed: true, reason: 'completed' };
  },
}));

// ---- middleware mock ----
mock.module('../../../../../middleware/error-handler', () => ({
  parseId: (v: string) => parseInt(v, 10),
  ValidationError: class ValidationError extends Error {
    constructor(msg: string) {
      super(msg);
      this.name = 'ValidationError';
    }
  },
  NotFoundError: class NotFoundError extends Error {
    constructor(msg: string) {
      super(msg);
      this.name = 'NotFoundError';
    }
  },
  RequirementReplanHeldError,
}));
