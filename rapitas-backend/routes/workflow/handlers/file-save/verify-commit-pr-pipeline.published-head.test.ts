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
let noPrResult: Record<string, unknown> | null = null;
let holds: Array<{ reason: string; metadata: Record<string, unknown> }> = [];

mock.module('../../../../services/workflow/requirement-replan-commit', () => ({
  assertReviewedTaskCurrent: async () => undefined,
  completeReviewedTask: async () => ({ committed: true, reason: 'verify_passed' }),
}));
// #1919: these tests use a prisma without workflowTransition; the result-question gate has its own tests.
mock.module('../../../../services/workflow/screen-mock/screen-mock-result-question', () => ({
  gateScreenMockResult: async () => 'pass',
}));
mock.module('../../../../config/logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }),
}));
mock.module('../../../../config', () => ({
  prisma: {
    task: {
      findUnique: async () => ({
        workflowStatus: 'verify_done',
        githubPrId: noPrResult ? null : 623,
      }),
    },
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
mock.module('./verify-pr-not-created-hold', () => ({
  holdForMissingPr: async (_id: number, reason: string, metadata: Record<string, unknown>) => {
    holds.push({ reason, metadata });
  },
}));
mock.module('./shared', () => ({ markLatestExecutionFailed: async () => {} }));
mock.module('./verify-commit-pr-gate-blocked', () => ({
  handleVerifyGateBlocked: async () => ({}),
}));
mock.module('./verify-commit-pr-side-effects', () => ({
  runVerifyCompletionSideEffects: () => {},
}));
mock.module('../../workflow-auto-commit', () => ({
  performAutoCommitAndPR: async () =>
    noPrResult ?? {
      requested: { autoCommit: true, autoCreatePR: true, autoMergePR: true },
      autoCommitResult: { success: true, filesChanged: 1 },
      autoPRResult: { success: true, prNumber: 623 },
      publishedRevision,
    },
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
    holds = [];
    noPrResult = null;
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

describe('verify_pr_not_created hold carries the conflict record (task 1821)', () => {
  const record = {
    version: 1,
    baseBranch: 'develop',
    files: [{ path: 'a.ts', type: 'moved_or_split' }],
    types: ['moved_or_split'],
    nextEntry: 'resolve_conflicts_first',
  };
  const noPr = (baseSyncResult?: unknown) => ({
    requested: { autoCommit: true, autoCreatePR: true, autoMergePR: false },
    autoCommitResult: { success: true, filesChanged: 1 },
    error: 'base(develop)とのマージ競合を自動解消できなかったため、auto-PRを中止しました。',
    baseSyncResult,
  });
  const run = () =>
    runVerifyCommitPrPipeline({
      taskId: 1664,
      completionReceipt: receipt,
      savedContent: '# 検証結果',
      preferredBaseBranchForVerify: null,
    });

  beforeEach(() => {
    holds = [];
    noPrResult = null;
  });

  test('passes the record from the base-sync result into the hold metadata', async () => {
    noPrResult = noPr({
      status: 'conflict_unresolved',
      conflicts: ['a.ts'],
      conflictRecord: record,
    });
    await run();
    expect(holds).toHaveLength(1);
    expect(holds[0].metadata.conflictRecord).toEqual(record);
    expect(holds[0].metadata.error).toContain('マージ競合');
  });

  test.each([
    ['no base-sync result', undefined],
    ['a malformed record', { status: 'conflict_unresolved', conflictRecord: { version: 7 } }],
  ])('leaves the key out for %s', async (_n, baseSyncResult) => {
    noPrResult = noPr(baseSyncResult);
    await run();
    expect(holds).toHaveLength(1);
    expect('conflictRecord' in holds[0].metadata).toBe(false);
  });
});
