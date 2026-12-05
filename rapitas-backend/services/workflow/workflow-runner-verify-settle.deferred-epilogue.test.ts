/**
 * waitForVerifyCompletion — deferred eligibility followed by the CLI epilogue
 *
 * Task 1597 (2026-11-30): the HTTP save deferred completion and its pipeline
 * resolved, the verifier exited, and the CLI epilogue settled the deferral and
 * ran commit / PR unregistered. The 60 s window ran out in between, the queue
 * item failed and the task was blocked before PR #1824 existed.
 *
 * Real: the CLI epilogue, the settle wait, the item's verify_done branch, the
 * in-flight registry and the verifier liveness check. Gate, DB and recovery are
 * stubbed.
 */
import { describe, test, expect, mock, beforeEach } from 'bun:test';
import type { TaskWorkflowState } from '../task/task-resolver';

process.env.RAPITAS_VERIFY_SETTLE_MS = '30';
process.env.RAPITAS_VERIFY_SETTLE_CAP_MS = '8000';

const TASK_ID = 1597;
const DEFERRED = 'verifier_eligibility_deferred';
const SETTLED = 'verifier_eligibility_settled';

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

let state: TaskWorkflowState;
/** Newest verify record of the task, as the transition table would answer. */
let latestCause: string | null = null;
/** Replaces the transition lookup for one test. */
let transitionLookup: (() => Promise<{ cause: string } | null>) | null = null;
/** The verify completion gate (jury + commit / PR) of the CLI epilogue. */
let gate: () => Promise<string> = async () => 'completed';

const prisma = {
  agentExecution: { findFirst: async () => null },
  workflowTransition: {
    findFirst: async () => {
      if (transitionLookup) return transitionLookup();
      return latestCause ? { cause: latestCause } : null;
    },
  },
};
mock.module('../../config', () => ({ prisma }));
mock.module('../../config/database', () => ({ prisma }));
mock.module('../memory/timeline', () => ({ appendEvent: async () => ({ id: 1 }) }));
mock.module('./auto-run/auto-run-selection', () => ({ hasLiveExecution: async () => false }));
mock.module('../task/task-resolver', () => ({ resolveTaskWorkflowState: async () => state }));
mock.module('./requirement-replan-guard', () => ({
  requirementReplannedSince: async () => false,
}));
mock.module('./workflow-cli-executor-epilogue-artifact', () => ({
  harvestInvestigationOutput: async () => undefined,
  loadPhaseArtifact: async () => '# verify',
  validatePhaseArtifact: async () => ({ ok: true }),
}));
mock.module('./workflow-cli-executor-epilogue-advance', () => ({
  advanceNoOutputPhase: async () => undefined,
  writeForwardAdvance: async () => undefined,
}));
mock.module('./workflow-cli-executor-helpers', () => ({ WF_STATUS_RANK: {} }));
mock.module('./workflow-cli-executor-verify-gate', () => ({
  resolveVerifyPhaseStatus: () => gate(),
}));
mock.module('./plan-auto-approve', () => ({ maybeAutoApprovePlan: async () => null }));
mock.module('./awaiting-ci-lookup', () => ({
  readTaskAwaitingCi: async () => false,
  isItemStillOwned: async () => true,
}));
mock.module('./verify-self-repair', () => ({ hasFreshVerifyRejection: async () => false }));
mock.module('./publish/verification-stop-record', () => ({
  hasFreshVerificationStop: async () => false,
}));
mock.module('./verify-settle-artifact-recovery', () => ({
  // No PR on record until the epilogue has finished (it then completes the task itself).
  recoverFromLandedArtifact: async () => false,
  isAwaitingRequiredMerge: async () => false,
  hasConflictResolutionPending: async () => false,
}));
mock.module('./review-hold', () => ({ readReviewHold: async () => null }));
mock.module('./workflow-runner-item-helpers', () => ({
  notifyParentOnSubtaskFailure: async () => undefined,
  propagateSubtaskCompletion: () => undefined,
}));

const { runPhaseEpilogue } = await import('./workflow-cli-executor-epilogue');
const { settleVerifyDone } = await import('./workflow-runner-item-verify');
const { registerVerifyCompletion, hasVerifyCompletionInFlight, resetVerifyCompletionRegistry } =
  await import('./verify-completion-inflight');

/** Statuses the runner wrote on its queue item. */
let writes: string[] = [];

function runSettle(): Promise<'continue' | 'break'> {
  return settleVerifyDone({
    deps: { broadcastItemUpdate: () => undefined },
    item: { id: 1, taskId: TASK_ID },
    queue: {
      updateStatus: async (_id: number, status: string) => {
        writes.push(status);
        return true;
      },
    },
    claim: { itemId: 1, claimedAt: undefined },
    signal: new AbortController().signal,
    parentId: null,
  } as unknown as Parameters<typeof settleVerifyDone>[0]);
}

function startEpilogue(): ReturnType<typeof runPhaseEpilogue> {
  return runPhaseEpilogue({
    taskId: TASK_ID,
    transition: { role: 'verifier', outputFile: 'verify', nextStatus: 'completed' },
    session: { id: 1 },
    result: { success: true, output: '' },
    resolvedWorktreePath: null,
    language: 'ja',
    phaseStartedAt: new Date(),
  } as unknown as Parameters<typeof runPhaseEpilogue>[0]);
}

/** Commit / PR that takes longer than the settle window, then completes the task. */
async function commitAndPr(ms: number): Promise<string> {
  await sleep(ms);
  state = { ...state, workflowStatus: 'completed' };
  return 'completed';
}

describe('verify settle across a deferred eligibility judgement', () => {
  beforeEach(() => {
    resetVerifyCompletionRegistry();
    state = {
      id: TASK_ID,
      status: 'in-progress',
      workflowStatus: 'verify_done',
      workflowMode: null,
      parentId: null,
    };
    latestCause = null;
    transitionLookup = null;
    writes = [];
    gate = async () => 'completed';
  });

  test('deferred save, resolved pipeline, settled epilogue: waits for commit / PR', async () => {
    latestCause = DEFERRED;
    registerVerifyCompletion(TASK_ID, Promise.resolve());
    await sleep(5);
    gate = () => {
      latestCause = SETTLED;
      return commitAndPr(3000);
    };
    const epilogue = startEpilogue();

    await runSettle();
    await epilogue;

    expect(writes).toEqual(['completed']);
  }, 15000);

  test('keeps waiting while the deferral is open, before the epilogue starts', async () => {
    latestCause = DEFERRED;
    gate = () => {
      latestCause = SETTLED;
      return commitAndPr(2500);
    };
    const settle = runSettle();
    await sleep(2500);
    const epilogue = startEpilogue();

    await settle;
    await epilogue;

    expect(writes).toEqual(['completed']);
  }, 15000);

  test('epilogue registering during the liveness lookup is not read as stuck', async () => {
    let lookups = 0;
    transitionLookup = async () => {
      lookups += 1;
      if (lookups === 1) return { cause: DEFERRED };
      if (lookups === 2) registerVerifyCompletion(TASK_ID, commitAndPr(1500));
      return { cause: SETTLED };
    };

    await runSettle();

    expect(writes).toEqual(['completed']);
  }, 15000);

  test('no deferral and nothing registered still fails the item', async () => {
    await runSettle();

    expect(writes).toEqual(['failed']);
  }, 15000);

  test('a deferral that never settles fails the item at the hard cap', async () => {
    latestCause = DEFERRED;
    const startedAt = Date.now();

    await runSettle();

    expect(writes).toEqual(['failed']);
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(8000);
  }, 15000);

  test('a throwing epilogue gate rejects and leaves nothing in flight', async () => {
    let inFlightInsideGate = false;
    gate = async () => {
      await sleep(1);
      inFlightInsideGate = hasVerifyCompletionInFlight(TASK_ID);
      throw new Error('gh pr create failed');
    };

    await expect(startEpilogue()).rejects.toThrow('gh pr create failed');
    await sleep(5);

    expect(inFlightInsideGate).toBe(true);
    expect(hasVerifyCompletionInFlight(TASK_ID)).toBe(false);
  });
});
