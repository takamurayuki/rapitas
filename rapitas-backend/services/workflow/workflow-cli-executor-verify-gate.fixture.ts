/**
 * workflow-cli-executor-verify-gate.fixture
 *
 * Shared doubles of the workflow-cli-executor-verify-gate tests (split for the
 * file-size limit): the replan review, commit/PR, the merge holds, the jury
 * gate and the task rows the gate reads. Importing it registers the module
 * mocks and a beforeEach that resets them. Not a test file itself.
 */
import { mock, beforeEach } from 'bun:test';
export const receipt = { taskId: 895 };
export const reviewReplan = mock(
  async (): Promise<{
    committed: boolean;
    reason: string;
    completionReceipt?: typeof receipt;
  }> => ({ committed: false, reason: 'no_mismatch', completionReceipt: receipt }),
);
export const completeReview = mock(
  async (_db: unknown, _receipt: unknown, _completion: unknown) => ({
    committed: true,
    reason: 'verify_passed',
  }),
);
export const preflight = mock(async () => undefined);
mock.module('./requirement-replan-commit', () => ({
  completeReviewedTask: completeReview,
  assertReviewedTaskCurrent: preflight,
}));
mock.module('./requirement-replan-service', () => ({ attemptRequirementReplan: reviewReplan }));

/**
 * Switches the doubles read (reset before each test). The last two are what
 * the epilogue reads after waiting for an HTTP review of the same save (task 1687).
 */
export const flags = {
  awaitingRequiredMerge: false,
  awaitingStagedPrCompletion: false,
  liveTask: null as { workflowStatus: string; haltReason: string | null } | null,
  latestVerify: null as { cause: string } | null,
  /** When the run's session was created; null = the read fails (task 1845). */
  sessionCreatedAt: null as Date | null,
  /** Id of the newest hold resolution (task 1845). */
  resolvedId: 0,
};

const noopLogger = {
  info: () => {},
  error: () => {},
  warn: () => {},
  debug: () => {},
  fatal: () => {},
};
mock.module('../../config/logger', () => ({
  createLogger: () => noopLogger,
  logger: noopLogger,
  getBackendLogFilePath: () => '/tmp/backend.log',
}));

export const taskUpdate = mock(() => Promise.resolve({}));
mock.module('../../config', () => ({
  prisma: {
    task: { update: taskUpdate, findUnique: async () => flags.liveTask },
    // NOTE: Screen-mock rows live in screen-mock-store reads, which these tests do not seed; answering
    // them with the verify row would look like a chosen mock with no html (task 1954).
    workflowTransition: {
      findFirst: async (a?: { where?: { cause?: unknown } }) =>
        JSON.stringify(a?.where?.cause ?? '').includes('screen_') ? null : flags.latestVerify,
    },
    agentSession: {
      findUnique: async () => {
        if (!flags.sessionCreatedAt) throw new Error('db down');
        return { createdAt: flags.sessionCreatedAt };
      },
    },
  },
}));

export const recordTransition = mock(() => Promise.resolve());
mock.module('./transition-recorder', () => ({ recordTransition }));

// NOTE: writeWorkflowFile is read by the screen-mock result gate the epilogue now loads; a mock
// without it makes that module fail to link and every test through the gate vanish.
mock.module('./workflow-file-utils', () => ({
  readWorkflowFile: mock(() => Promise.resolve('# verify')),
  writeWorkflowFile: mock(() => Promise.resolve()),
}));

// Without a mock the diff decides (#2056); the task here changes no screen file.
mock.module('./screen-mock/screen-diff-check', () => ({
  checkScreenDiff: async () => ({ kind: 'none' }),
}));

mock.module('./completion-gate', () => ({
  evaluateCompletionGate: () => Promise.resolve({ allow: true, reason: 'real diff' }),
}));

mock.module('./durable-blocked-write', () => ({
  writeBlockedStatusDurable: mock(() => Promise.resolve()),
}));

export const freshRejection = mock(async () => false);
mock.module('./verify-self-repair', () => ({
  hasFreshVerifyRejection: freshRejection,
  attemptVerifyRepair: () => Promise.resolve({ bounced: false, stale: false }),
}));

export const linkedPr = mock(async () => true);
export const autoCommit = mock(async () => ({}));
mock.module('../../routes/workflow/workflow-auto-commit', () => ({
  performAutoCommitAndPR: autoCommit,
  isNoChangeCompletion: () => false,
}));
mock.module('./workflow-cli-executor-helpers', () => ({
  // Read by the epilogue entry (workflow-cli-executor-epilogue.override-yield.test.ts).
  WF_STATUS_RANK: {},
  taskHasLinkedPr: linkedPr,
  wasVerifyValidationFailureJustRecorded: () => Promise.resolve(false),
}));

mock.module('./verify-settle-artifact-recovery', () => ({
  isAwaitingRequiredMerge: () => Promise.resolve(flags.awaitingRequiredMerge),
  isAwaitingStagedPrCompletion: () => Promise.resolve(flags.awaitingStagedPrCompletion),
}));

export const holdForRequiredMerge = mock(() => Promise.resolve(true));
mock.module('./required-merge-hold', () => ({
  holdForRequiredMerge,
  AWAITING_REQUIRED_MERGE_CAUSE: 'verify_awaiting_required_merge',
}));

export const inFlightWait = mock(async () => true);
mock.module('./pr-in-flight-wait', () => ({
  waitForInFlightPr: inFlightWait,
  PR_CREATION_IN_FLIGHT_ERROR: 'PR作成が別プロセスで進行中のためスキップしました',
}));

// The epilogue jury gate is unit-tested in verify-fallback-jury-gate.test.ts;
// here only its contract with the caller (stop → no commit/PR) is pinned.
export const fallbackJury = mock(
  async (_p: unknown): Promise<{ stop: boolean; phaseStatus?: string }> => ({ stop: false }),
);
mock.module('./verify-fallback-jury-gate', () => ({ runFallbackJuryGate: fallbackJury }));
// Pinned in workflow-cli-executor-verify-gate.verifier-eligibility.test.ts.
export const eligibility = mock(async (_p: { baseline?: unknown }) => ({
  outcome: 'ok',
  judgement: { status: 'eligible' },
}));
mock.module('./publish/override/resolution-baseline', () => ({
  readResolutionBaseline: async () => ({
    readable: true,
    resolvedId: flags.resolvedId,
    action: null,
  }),
}));
mock.module('./verifier-eligibility', () => ({
  holdIfVerifierIneligible: eligibility,
  VERIFIER_ELIGIBILITY_DEFERRED_CAUSE: 'verifier_eligibility_deferred',
  VERIFIER_ELIGIBILITY_SETTLED_CAUSE: 'verifier_eligibility_settled',
}));

export const { resolveVerifyPhaseStatus } = await import('./workflow-cli-executor-verify-gate');

/** Minimal passing-verify input: PR already linked, completion gate allows. */
export function params() {
  return {
    taskId: 895,
    transition: { role: 'verifier', outputFile: 'verify', nextStatus: 'completed' },
    session: { id: 7 },
    currentWfStatus: 'verify_done',
    fileContent: '# 検証結果',
    validation: { ok: true, severity: 0, summary: 'ok', missingSections: [] },
    resolvedWorktreePath: 'C:\\work\\wt',
  } as unknown as Parameters<typeof resolveVerifyPhaseStatus>[0];
}

beforeEach(() => {
  fallbackJury.mockReset().mockResolvedValue({ stop: false });
  linkedPr.mockReset().mockResolvedValue(true);
  preflight.mockReset().mockResolvedValue(undefined);
  autoCommit.mockClear();
  freshRejection.mockReset().mockResolvedValue(false);
  reviewReplan
    .mockReset()
    .mockResolvedValue({ committed: false, reason: 'no_mismatch', completionReceipt: receipt });
  completeReview.mockReset().mockResolvedValue({ committed: true, reason: 'verify_passed' });
  taskUpdate.mockClear();
  recordTransition.mockClear();
  holdForRequiredMerge.mockClear();
  flags.awaitingRequiredMerge = false;
  flags.awaitingStagedPrCompletion = false;
  flags.liveTask = null;
  flags.latestVerify = null;
  flags.sessionCreatedAt = null;
  flags.resolvedId = 0;
  eligibility.mockClear();
});
