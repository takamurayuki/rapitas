/**
 * publication-failure-metadata tests
 *
 * All four writers of a "no PR" row keep the same failure facts: the masked
 * push output and the conflicted files (task 1862). Each is called through its
 * production entry, with only the row writers doubled.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';

const silent = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
const warnings: Array<Record<string, unknown>> = [];
const logger = { ...silent, warn: (fields: Record<string, unknown>) => warnings.push(fields) };
// #1919: this test's prisma has no workflowTransition; the result-question gate has its own tests.
mock.module('../screen-mock/screen-mock-result-question', () => ({
  gateScreenMockResult: async () => 'pass',
}));
mock.module('../../../config/logger', () => ({ createLogger: () => logger, logger }));

const prismaDouble = {
  task: {
    findUnique: async () => ({ status: 'blocked', workflowStatus: 'verify_done', themeId: null }),
    updateMany: async () => ({ count: 0 }),
  },
};
mock.module('../../../config', () => ({ prisma: prismaDouble }));
mock.module('../../../config/database', () => ({ prisma: prismaDouble }));

const rows: Array<{ cause: string; metadata: Record<string, unknown> }> = [];
const keepRow = (row: { cause: string; metadata?: Record<string, unknown> }) => {
  rows.push({ cause: row.cause, metadata: row.metadata ?? {} });
};
const blockedWriteSupport = await import('../blocked-write-support');
mock.module('../blocked-write-support', () => ({
  ...blockedWriteSupport,
  blockTaskOrRecordReason: async (_db: unknown, input: Parameters<typeof keepRow>[0]) => {
    keepRow(input);
    return true;
  },
}));
mock.module('../transition-recorder', () => ({
  recordTransition: async (input: Parameters<typeof keepRow>[0]) => keepRow(input),
}));

const conflictRecord = {
  version: 1,
  baseBranch: 'develop',
  files: [{ path: 'rapitas-backend/a.ts', type: 'other' }],
  types: ['other'],
  nextEntry: 'resolve_conflicts_first',
};
const PUSH_OUTPUT = '[stdout]\n❌ Frontend typecheck failed';
const failed = {
  requested: { autoCommit: true, autoCreatePR: true, autoMergePR: false },
  autoCommitResult: { success: true, filesChanged: 2 },
  autoPRResult: {
    success: false,
    error: 'Command failed: git push',
    pushOutput: PUSH_OUTPUT,
  },
  baseSyncResult: {
    status: 'conflict_unresolved' as const,
    changedFiles: 0,
    conflicts: ['rapitas-backend/a.ts'],
    detail: '',
    conflictRecord,
  },
};
mock.module('../../../routes/workflow/workflow-auto-commit', () => ({
  performAutoCommitAndPR: async () => failed,
  isNoChangeCompletion: () => false,
}));
mock.module('../github-outage/publish-wait', () => ({
  holdPublishWait: async () => true,
  publicationStateAfter: async () => 'normal',
  settlePrStagePublication: async () => {},
  holdCiRepairForOutage: async () => false,
}));
mock.module('../github-outage/publish-wait-records', () => ({
  isPublishWaitOpen: async () => false,
}));
mock.module('../workflow-cli-executor-helpers', () => ({
  taskHasLinkedPr: async () => false,
  wasVerifyValidationFailureJustRecorded: async () => false,
}));

// HTTP save pipeline
mock.module('../requirement-replan-commit', () => ({
  assertReviewedTaskCurrent: async () => {},
  completeReviewedTask: async () => ({ committed: true }),
}));
mock.module('../automation-policy', () => ({
  resolveLandingMode: () => 'pr',
  resolveAutomationPolicy: async () => ({ autoMergePR: false }),
  isStagedCompletionEnabled: () => true,
}));
mock.module('../completion-gate', () => ({
  shouldDeferCompletionForCi: () => true,
  evaluateCompletionGate: async () => ({ allow: true, reason: 'has_changes' }),
}));
mock.module('../../../routes/workflow/handlers/file-save/shared', () => ({
  markLatestExecutionFailed: async () => {},
}));
mock.module('../../../routes/workflow/handlers/file-save/verify-commit-pr-gate-blocked', () => ({
  handleVerifyGateBlocked: async () => ({}),
}));
mock.module('../../../routes/workflow/handlers/file-save/verify-commit-pr-side-effects', () => ({
  runVerifyCompletionSideEffects: () => {},
}));
mock.module('../../../routes/workflow/handlers/file-save/verify-commit-pr-publish-outcome', () => ({
  resolvePrPublication: async () => ({ state: 'normal', prSatisfied: false }),
}));

// CLI epilogue
mock.module('../verify-gate-finalize', () => ({
  settleBehindHttpReview: async (_id: number, status: string) => ({ proceed: true, status }),
  finalizeReviewedVerify: async () => {},
  asPhaseStatus: (status: string) => status,
  yieldToOverridePublish: async () => null,
}));
mock.module('../verify-self-repair', () => ({ hasFreshVerifyRejection: async () => false }));
mock.module('../requirement-replan-service', () => ({
  attemptRequirementReplan: async () => ({
    committed: false,
    reason: 'no_mismatch',
    completionReceipt: { taskId: 5, review: null },
  }),
}));
mock.module('../verifier-eligibility', () => ({
  holdIfVerifierIneligible: async () => ({ outcome: 'ok' }),
}));
mock.module('../verify-fallback-jury-gate', () => ({
  runFallbackJuryGate: async () => ({ stop: false }),
}));
mock.module('../../github/agent-created-pr-adoption', () => ({
  adoptAgentCreatedPr: async () => false,
}));

// Lightweight retry
mock.module('../workflow-file-utils', () => ({ readWorkflowFile: async () => '# verify' }));
mock.module('../verifier-completion-check', () => ({
  verifierConfirmedForCompletion: async () => true,
}));

const { publicationFailureMetadata } = await import('./publication-failure-metadata');
const { runVerifyCommitPrPipeline } =
  await import('../../../routes/workflow/handlers/file-save/verify-commit-pr-pipeline');
const { resolveVerifyPhaseStatus } = await import('../workflow-cli-executor-verify-gate');
const { settlePublication } = await import('./publication-settle');
const { attemptPrOnlyRecovery } = await import('../blocked-pr-retry-recovery');

const expected = { prError: 'Command failed: git push', pushOutput: PUSH_OUTPUT, conflictRecord };

beforeEach(() => {
  rows.length = 0;
  warnings.length = 0;
});

const onlyRow = (cause: string) => {
  expect(rows).toHaveLength(1);
  expect(rows[0].cause).toBe(cause);
  return rows[0].metadata;
};

describe('every writer of a missing-PR row keeps the failure facts', () => {
  test('HTTP hold records pushOutput', async () => {
    await runVerifyCommitPrPipeline({
      taskId: 5,
      savedContent: '# verify',
      preferredBaseBranchForVerify: null,
      completionReceipt: { taskId: 5 } as never,
    });

    expect(onlyRow('verify_pr_not_created')).toMatchObject(expected);
    expect(warnings.some((w) => w.pushOutput === PUSH_OUTPUT)).toBe(true);
  });

  test('CLI block records pushOutput', async () => {
    await resolveVerifyPhaseStatus({
      taskId: 5,
      transition: { role: 'verifier', nextStatus: 'verify_done', outputFile: 'verify' },
      session: { id: 1 },
      currentWfStatus: 'verify_done',
      fileContent: '# verify',
      validation: { ok: true, severity: 0 } as never,
      resolvedWorktreePath: null,
    });

    expect(onlyRow('verify_pr_not_created')).toMatchObject(expected);
    expect(warnings.some((w) => w.pushOutput === PUSH_OUTPUT)).toBe(true);
  });

  test('settlement hold records conflict files', async () => {
    const ended = await settlePublication({
      taskId: 5,
      verifyContent: '# verify',
      acpr: failed,
      publisher: { isNoChangeCompletion: () => false, handleVerifyGateBlocked: async () => ({}) },
      source: 'test',
      metadata: { reviewOverride: true },
    } as never);

    expect(ended).toBe('pr_not_created');
    expect(onlyRow('verify_pr_not_created')).toMatchObject({ ...expected, reviewOverride: true });
  });

  test('lightweight retry row records pushOutput', async () => {
    expect(await attemptPrOnlyRecovery(5)).toBe('failed');

    expect(onlyRow('verify_pr_retry_lightweight')).toMatchObject(expected);
    expect(warnings.some((w) => w.pushOutput === PUSH_OUTPUT)).toBe(true);
  });
});

test('no output and no conflict add no keys to the row', () => {
  const metadata = publicationFailureMetadata({ error: undefined });

  expect(JSON.parse(JSON.stringify(metadata))).toEqual({});
});
