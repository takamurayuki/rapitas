/**
 * verify-commit-pr-pipeline — published head record (task 1664)
 *
 * `verify_passed_awaiting_ci` must carry the HEAD that was published, so a
 * later answer can prove the PR still holds the verified code.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';
import type { CompletionReviewReceipt } from '../../../../services/workflow/requirement-replan-commit';

const HEAD = 'a'.repeat(40);
let transitions: Array<{ cause: string; metadata?: Record<string, unknown> }> = [];
let publishedRevision: string | null | undefined;

mock.module('../../../../services/workflow/requirement-replan-commit', () => ({
  assertReviewedTaskCurrent: async () => undefined,
  completeReviewedTask: async () => ({ committed: true, reason: 'verify_passed' }),
}));
mock.module('../../../../config/logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }),
}));
mock.module('../../../../config', () => ({
  prisma: {
    task: { findUnique: async () => ({ workflowStatus: 'verify_done', githubPrId: 623 }) },
    gitHubPullRequest: { findFirst: async () => null },
  },
}));
mock.module('../../../../services/workflow/transition-recorder', () => ({
  recordTransition: async (input: { cause: string; metadata?: Record<string, unknown> }) => {
    transitions.push(input);
  },
}));
mock.module('../../../../services/workflow/automation-policy', () => ({
  resolveLandingMode: () => 'merge',
}));
mock.module('../../../../services/workflow/completion-gate', () => ({
  shouldDeferCompletionForCi: () => true,
}));
mock.module('./shared', () => ({ markLatestExecutionFailed: async () => {} }));
mock.module('./verify-commit-pr-gate-blocked', () => ({
  handleVerifyGateBlocked: async () => ({}),
}));
mock.module('./verify-commit-pr-side-effects', () => ({
  runVerifyCompletionSideEffects: () => {},
}));
mock.module('../../workflow-auto-commit', () => ({
  performAutoCommitAndPR: async () => ({
    requested: { autoCommit: true, autoCreatePR: true, autoMergePR: true },
    autoCommitResult: { success: true, filesChanged: 1 },
    autoPRResult: { success: true, prNumber: 623 },
    publishedRevision,
  }),
  isNoChangeCompletion: () => false,
}));

const { runVerifyCommitPrPipeline } = await import('./verify-commit-pr-pipeline');

const receipt = { taskId: 1664 } as unknown as CompletionReviewReceipt;

async function awaitingCiMetadata(): Promise<Record<string, unknown> | undefined> {
  await runVerifyCommitPrPipeline({
    taskId: 1664,
    completionReceipt: receipt,
    savedContent: '# 検証結果',
    preferredBaseBranchForVerify: null,
  });
  return transitions.find((t) => t.cause === 'verify_passed_awaiting_ci')?.metadata;
}

describe('verify_passed_awaiting_ci publishedHead', () => {
  beforeEach(() => {
    transitions = [];
  });

  test('records the published HEAD', async () => {
    publishedRevision = HEAD;
    expect(await awaitingCiMetadata()).toMatchObject({ prNumber: 623, publishedHead: HEAD });
  });

  test.each([null, undefined])('leaves no head when publication gave %p', async (value) => {
    publishedRevision = value;
    expect((await awaitingCiMetadata())?.publishedHead ?? null).toBeNull();
  });
});
