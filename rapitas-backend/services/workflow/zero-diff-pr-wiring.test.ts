/**
 * zero-diff-pr wiring tests (task 1665)
 *
 * The HTTP save gate, completion gate and commit/PR stage, and the CLI
 * epilogue and validator really consult the zero-diff verdict. The verdict
 * itself is pinned in zero-diff-pr-completion.test.ts and is a double here.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';
import type { ZeroDiffVerdict } from './zero-diff-pr-completion';

mock.module('../../config/logger', () => ({
  createLogger: () => ({ info() {}, warn() {}, error() {}, debug() {} }),
}));

const MANUAL_TITLE = 'PR #1804 の競合を解く';
const SYSTEM_TITLE = 'PR #1804 の競合を解消';
let title = MANUAL_TITLE;
let githubPrId: number | null = 1804;
const createRow = mock(async (_a: unknown) => undefined);
mock.module('../../config', () => ({
  prisma: {
    task: { findUnique: async () => ({ title, githubPrId, description: null }) },
    agentSession: { findFirst: async () => ({ worktreePath: '/wt' }) },
    workflowTransition: { create: createRow, findFirst: async () => null },
  },
}));

let verdict: ZeroDiffVerdict = { kind: 'not_applicable' };
const exempt = mock(async (_p: unknown) => ({
  ok: true,
  missingSections: [],
  severity: 0,
  summary: 'waived',
}));
const classify = mock(async (_id: number) => verdict);
mock.module('./zero-diff-pr-completion', () => ({
  classifyZeroDiffTarget: classify,
  applyZeroDiffClaimExemption: exempt,
}));

const emptyDiffGate = mock(async () => ({ allow: true, reason: 'no_changes_but_justified' }));
mock.module('./completion-gate', () => ({ evaluateCompletionGate: emptyDiffGate }));
const blockEmpty = mock(async (_db: unknown, _r: unknown, _reason: string) => undefined);
mock.module('./reviewed-empty-diff', () => ({ blockReviewedEmptyDiff: blockEmpty }));
let eligibility = 'ok';
mock.module('./verifier-eligibility', () => ({
  holdIfVerifierIneligible: async () => ({ outcome: eligibility }),
}));
const complete = mock(async (_db: unknown, _r: unknown, _c: unknown) => ({
  committed: true,
  reason: 'conflict_resolution_completed',
}));
mock.module('./requirement-replan-commit', () => ({
  completeReviewedTask: complete,
  assertReviewedTaskCurrent: async () => undefined,
}));
const receipt = { taskId: 10 } as never;
mock.module('./requirement-replan-service', () => ({
  attemptRequirementReplan: async () => ({
    committed: false,
    reason: 'no_mismatch',
    completionReceipt: receipt,
  }),
}));
mock.module('./verify-settle-artifact-recovery', () => ({
  isAwaitingRequiredMerge: async () => true,
  isAwaitingStagedPrCompletion: async () => false,
}));
// CAS double: parks the task only from the status it is actually in.
let wfStatus = 'verify_done';
const hold = mock(async (p: { fromStatus: string | null }) => {
  if (p.fromStatus !== wfStatus) return false;
  wfStatus = 'verify_done';
  return true;
});
mock.module('./required-merge-hold', () => ({
  holdForRequiredMerge: hold,
  AWAITING_REQUIRED_MERGE_CAUSE: 'verify_awaiting_required_merge',
}));
mock.module('../task/task-resolver', () => ({ resolvePreferredBaseBranch: async () => 'develop' }));
const readMergeVerdict = mock(async () => ({ dirty: false, state: 'UNKNOWN' }));
mock.module('../../routes/workflow/handlers/file-save/conflict-pr-merge-state', () => ({
  readConflictPrVerdict: readMergeVerdict,
}));
mock.module('../../routes/workflow/handlers/file-save/verify-commit-pr-pipeline', () => ({
  runVerifyCommitPrPipeline: async () => {
    throw new Error('pipeline must not run');
  },
}));
const repair = mock(async () => ({ bounced: true, newStatus: 'plan_approved' }));
mock.module('./verify-self-repair', () => ({
  attemptVerifyRepair: repair,
  hasFreshVerifyRejection: async () => false,
}));
mock.module('./transition-recorder', () => ({ recordTransition: async () => undefined }));
mock.module('./verify-gate-finalize', () => ({
  settleBehindHttpReview: async (_id: number, status: string) => ({ proceed: true, status }),
  asPhaseStatus: (status: string) => status,
  finalizeReviewedVerify: async () => {
    throw new Error('ordinary completion must not run');
  },
}));
const noChangeBlock = mock(async (_p: { reason?: string }) => 'in_progress');
mock.module('./workflow-cli-executor-no-change-block', () => ({
  blockVerifyWithoutChanges: noChangeBlock,
}));
mock.module('./verify-claim-loader', () => ({ loadMeasuredVerification: async () => undefined }));
mock.module('./plan-for-verify', () => ({ loadPlanContentForVerify: async () => undefined }));
mock.module('./verify-draft/verify-draft-gate', () => ({
  observeDraftShadow: async () => undefined,
  applyDraftRejections: async (base: unknown) => base,
}));

const { runVerifyCompletionGate } =
  await import('../../routes/workflow/handlers/file-save/verify-completion-gate');
const { runVerifyCommitPrCompletion } =
  await import('../../routes/workflow/handlers/file-save/verify-commit-pr');
const { runVerifySaveGate } =
  await import('../../routes/workflow/handlers/file-save/status-transition-verify-gate');
const { resolveVerifyPhaseStatus } = await import('./workflow-cli-executor-verify-gate');
const { validateOutputWithMeasured } = await import('./workflow-cli-executor-helpers');

const confirmed = (form: 'manual' | 'system'): ZeroDiffVerdict => ({
  kind: 'confirmed',
  form,
  evidence: {
    prNumber: 1804,
    repository: 'o/r',
    state: 'MERGED',
    mergeable: 'UNKNOWN',
    mergeStateStatus: 'UNKNOWN',
    headSha: 'abc',
    mergedAt: '2026-11-30T00:00:00Z',
    checkedAt: '2026-12-01T00:00:00Z',
  },
});
const unconfirmed = (form: 'manual' | 'system', dirty = false): ZeroDiffVerdict => ({
  kind: 'unconfirmed',
  form,
  prNumber: 1804,
  reason: dirty ? 'pr_conflicting' : 'lookup_failed',
  dirty,
});
const gateParams = {
  completionReceipt: receipt,
  taskId: 10,
  fileType: 'verify' as const,
  newStatus: 'verify_done',
  savedContent: '変更不要',
};
const commit = (conflictTitle: string, manualZeroDiff?: true) =>
  runVerifyCommitPrCompletion({
    ...gateParams,
    verifyGateBlocked: false,
    staleVerifyRequest: false,
    isConflictResolutionTask: true,
    conflictTask: { title: conflictTitle, githubPrId: 1804, manualZeroDiff },
    preferredBaseBranchForVerify: null,
  });
const cli = () =>
  resolveVerifyPhaseStatus({
    taskId: 10,
    transition: { role: 'verifier' } as never,
    session: { id: 1 },
    currentWfStatus: 'in_progress',
    fileContent: '変更不要',
    validation: { ok: true, missingSections: [], severity: 0, summary: '' },
    resolvedWorktreePath: '/wt',
  });

beforeEach(() => {
  title = MANUAL_TITLE;
  githubPrId = 1804;
  verdict = { kind: 'not_applicable' };
  eligibility = 'ok';
  wfStatus = 'verify_done';
  for (const m of [createRow, emptyDiffGate, blockEmpty, complete, hold, readMergeVerdict]) {
    m.mockClear();
  }
  repair.mockClear();
  classify.mockClear();
  noChangeBlock.mockClear();
  exempt.mockClear();
});

describe('HTTP path', () => {
  test('a confirmed manual task skips the empty-diff gate as a conflict task', async () => {
    verdict = confirmed('manual');
    const out = await runVerifyCompletionGate(gateParams);
    expect(out).toMatchObject({ isConflictResolutionTask: true, verifyGateBlocked: false });
    expect(out.conflictTask).toMatchObject({ githubPrId: 1804, manualZeroDiff: true });
    expect(emptyDiffGate).not.toHaveBeenCalled();
  });

  // The ordinary verify path must not pay a second task read (callers queue
  // their prisma answers in order, so an extra read shifts every later one).
  test('a task with no target PR is not classified at all', async () => {
    githubPrId = null;
    await runVerifyCompletionGate(gateParams);
    expect(classify).not.toHaveBeenCalled();
  });

  test('a task whose text never names its PR number is not classified', async () => {
    title = 'PR #18045 の競合を解く';
    await runVerifyCompletionGate(gateParams);
    expect(classify).not.toHaveBeenCalled();
  });

  test('an unconfirmed manual task is blocked even with a written justification', async () => {
    verdict = unconfirmed('manual');
    const out = await runVerifyCompletionGate(gateParams);
    expect(out.verifyGateBlocked).toBe(true);
    expect(blockEmpty.mock.calls[0][2]).toBe('zero_diff_pr_unconfirmed:lookup_failed');
    expect(emptyDiffGate).not.toHaveBeenCalled();
  });

  test('a merged PR completes although the merge-state read reports UNKNOWN', async () => {
    verdict = confirmed('manual');
    const out = await commit(MANUAL_TITLE, true);
    expect(out).toMatchObject({ newStatus: 'completed', taskMarkedDone: true });
    expect(createRow).toHaveBeenCalledTimes(1);
    expect(readMergeVerdict).not.toHaveBeenCalled();
    expect(hold).not.toHaveBeenCalled();
  });

  test('a confirmed system task waits for its required merge', async () => {
    verdict = confirmed('system');
    const out = await commit(SYSTEM_TITLE);
    expect(out.taskMarkedDone).toBe(false);
    expect(hold).toHaveBeenCalledTimes(1);
    expect(complete).not.toHaveBeenCalled();
  });

  test('a manual task whose target stopped being confirmed is blocked, not completed', async () => {
    for (const v of [unconfirmed('manual'), { kind: 'not_applicable' } as const]) {
      verdict = v;
      expect((await commit(MANUAL_TITLE, true)).taskMarkedDone).toBe(false);
    }
    expect(blockEmpty).toHaveBeenCalledTimes(2);
    expect(complete).not.toHaveBeenCalled();
    expect(readMergeVerdict).not.toHaveBeenCalled();
  });

  test('a system task: DIRTY goes to self-repair, other unconfirmed reasons hold', async () => {
    title = SYSTEM_TITLE;
    verdict = unconfirmed('system', true);
    expect((await commit(SYSTEM_TITLE)).newStatus).toBe('plan_approved');
    expect(repair).toHaveBeenCalledTimes(1);
    verdict = unconfirmed('system');
    expect((await commit(SYSTEM_TITLE)).taskMarkedDone).toBe(false);
    expect(repair).toHaveBeenCalledTimes(1);
    expect(hold).not.toHaveBeenCalled();
    expect(complete).not.toHaveBeenCalled();
  });

  test('the save gate applies the exemption to its validator result', async () => {
    const out = await runVerifySaveGate({
      taskId: 10,
      currentStatus: 'in_progress',
      savedContent: 'x',
    });
    expect(exempt).toHaveBeenCalledTimes(1);
    expect(out).toMatchObject({ newStatus: 'verify_done' });
  });
});

describe('CLI path', () => {
  test('a rejected verify consults the exemption; research does not', async () => {
    expect((await validateOutputWithMeasured(10, 'verify', 'x')).summary).toBe('waived');
    await validateOutputWithMeasured(10, 'research', 'x');
    expect(exempt).toHaveBeenCalledTimes(1);
  });

  test('a confirmed manual task completes without the empty-diff gate', async () => {
    verdict = confirmed('manual');
    expect(await cli()).toBe('completed');
    expect(createRow).toHaveBeenCalledTimes(1);
    expect(complete).toHaveBeenCalledTimes(1);
    expect(emptyDiffGate).not.toHaveBeenCalled();
  });

  test('a confirmed system task at in_progress is parked at verify_done for the merge', async () => {
    verdict = confirmed('system');
    wfStatus = 'in_progress';
    expect(await cli()).toBe('in_progress');
    expect(hold).toHaveBeenCalledTimes(1);
    expect(wfStatus).toBe('verify_done');
    expect(complete).not.toHaveBeenCalled();
  });

  test('an unconfirmed target blocks, for system tasks too', async () => {
    verdict = unconfirmed('system', true);
    expect(await cli()).toBe('in_progress');
    expect(noChangeBlock.mock.calls[0][0].reason).toBe('zero_diff_pr_unconfirmed:pr_conflicting');
    expect(complete).not.toHaveBeenCalled();
  });

  test('an ineligible verifier neither records nor completes', async () => {
    verdict = confirmed('manual');
    eligibility = 'held';
    expect(await cli()).toBe('in_progress');
    expect(createRow).not.toHaveBeenCalled();
    expect(complete).not.toHaveBeenCalled();
  });
});
