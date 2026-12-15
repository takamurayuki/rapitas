/**
 * verify-post-save-pipeline.fixture
 *
 * Shared doubles of verify-post-save-pipeline.test.ts (split for the file-size
 * limit): the three stages held "in flight" until a test settles them, the
 * advance after the jury (task 1687), and the REAL in-flight registry.
 * Importing it registers the module mocks. Not a test file itself.
 */
import { mock } from 'bun:test';

mock.module('../../../../config/logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }),
}));

// The real registry traces start/settle to the timeline; keep that off the DB.
export const appendEventMock = mock((_e: { eventType: string; payload?: unknown }) =>
  Promise.resolve({ id: 1 }),
);
mock.module('../../../../services/memory/timeline', () => ({ appendEvent: appendEventMock }));

/** A promise plus its resolver/rejecter, so a stage can be held "in flight". */
export function deferred<T>(): {
  promise: Promise<T>;
  resolve: (v: T) => void;
  reject: (e: unknown) => void;
} {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

export interface GateOutcome {
  verifyGateBlocked: boolean;
  completionDeferred?: boolean;
  conflictTask: { title: string | null; githubPrId: number | null } | null;
  isConflictResolutionTask: boolean;
  preferredBaseBranchForVerify: string | null;
}
export interface ReviewOutcome {
  newStatus?: string;
  verifyGateBlocked: boolean;
  staleVerifyRequest: boolean;
}
export interface CommitPrOutcome {
  newStatus?: string;
  taskMarkedDone: boolean;
  autoCommitPRResult: Record<string, unknown>;
}

/** The three stages, each held "in flight" until a test settles it (renewed per test). */
export const stages = {
  gate: deferred<GateOutcome>(),
  review: deferred<ReviewOutcome>(),
  commitPr: deferred<CommitPrOutcome>(),
};

export const gateMock = mock((_p: unknown) => stages.gate.promise);
export const reviewMock = mock((_p: unknown) => stages.review.promise);
export const commitPrMock = mock((_p: unknown) => stages.commitPr.promise);

mock.module('./verify-completion-gate', () => ({ runVerifyCompletionGate: gateMock }));
mock.module('./verify-adversarial-review', () => ({ runAdversarialDiffReview: reviewMock }));
mock.module('./verify-commit-pr', () => ({ runVerifyCommitPrCompletion: commitPrMock }));
// Task 1589: the post-jury re-judgement of the verifier. Eligible here, so these
// tests stay about the in-flight registry (the relief has its own test file).
export const reliefMock = mock(async (_p: { baseline?: unknown }) => ({
  outcome: 'ok',
  judgement: { status: 'eligible' },
}));
mock.module('../../../../services/workflow/verifier-eligibility', () => ({
  holdIfVerifierIneligible: reliefMock,
}));
// Task 1845: the newest hold resolution the save's inquiries start from.
export const resolution = { resolvedId: 0 };
mock.module('../../../../services/workflow/publish/override/resolution-baseline', () => ({
  readResolutionBaseline: async () => ({ readable: true, ...resolution, action: null }),
}));

// Task 1687: the in_progress → verify_done advance after the jury, and the records around it.
export const RECEIPT = {
  taskId: 0,
  executionId: null,
  evaluatedUpdatedAt: new Date(1_000),
  review: { snapshotDigest: 'd', durationMs: 1, tokensUsed: 0, modelName: null, verdict: {} },
};
export const ADVANCED = { ...RECEIPT, evaluatedUpdatedAt: new Date(2_000) };
export const advanceMock = mock(async (_db: unknown, _r: unknown): Promise<unknown> => ADVANCED);
mock.module('../../../../services/workflow/requirement-replan-commit', () => ({
  advanceReviewedVerify: advanceMock,
}));
export const recordTransitionMock = mock(async (_t: { cause: string }) => {});
mock.module('../../../../services/workflow/transition-recorder', () => ({
  recordTransition: recordTransitionMock,
}));
/** The task row the stop classification reads (renewed per test). */
export const live = {
  task: { status: 'in-progress', haltReason: null } as {
    status: string;
    haltReason: string | null;
  } | null,
};
mock.module('../../../../config', () => ({
  prisma: { task: { findUnique: async () => live.task } },
}));

// NOTE: verify-completion-inflight is intentionally NOT mocked — this test
// exercises the real registry to prove hasVerifyCompletionInFlight() actually
// observes the whole pipeline's lifetime.
// Load before any test: a cold dynamic import of this module outlasts tick()'s fixed turns.
await import('../../../../services/workflow/review-hold-state');
export const { runVerifyPostSaveAutomation } = await import('./verify-post-save-pipeline');
export const { hasVerifyCompletionInFlight, resetVerifyCompletionRegistry } =
  await import('../../../../services/workflow/verify-completion-inflight');

export const GATE_OPEN: GateOutcome = {
  verifyGateBlocked: false,
  conflictTask: { title: 'task', githubPrId: null },
  isConflictResolutionTask: false,
  preferredBaseBranchForVerify: 'develop',
};

/** Inputs of a passing verify.md save of `taskId`. */
export function params(taskId: number, fileType: 'verify' | 'research' = 'verify') {
  return {
    taskId,
    fileType,
    newStatus: 'verify_done',
    savedContent: '# 検証結果',
    completionReceipt: { ...RECEIPT, taskId },
  };
}

/** Let the registry's chain (and the stages' dynamic imports) run after a stage settles. */
export async function tick(): Promise<void> {
  for (let i = 0; i < 4; i++) await new Promise((r) => setTimeout(r, 0));
}

/** Renew the stages and clear every double (call from beforeEach). */
export function resetPipelineDoubles(): void {
  resetVerifyCompletionRegistry();
  stages.gate = deferred<GateOutcome>();
  stages.review = deferred<ReviewOutcome>();
  stages.commitPr = deferred<CommitPrOutcome>();
  gateMock.mockClear();
  reviewMock.mockClear();
  commitPrMock.mockClear();
  appendEventMock.mockClear();
  advanceMock.mockClear();
  advanceMock.mockImplementation(async () => ADVANCED);
  recordTransitionMock.mockClear();
  reliefMock.mockClear();
  resolution.resolvedId = 0;
  live.task = { status: 'in-progress', haltReason: null };
}
