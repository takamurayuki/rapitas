/**
 * workflow-cli-executor-epilogue.override-yield テスト
 *
 * Task 1845: the CLI epilogue's production entry (runPhaseEpilogue) runs the
 * real verify gate, which yields to a review-hold override's publication —
 * on arrival and again right before it commits.
 */
import { beforeEach, expect, mock, test } from 'bun:test';
import {
  autoCommit,
  completeReview,
  eligibility,
  fallbackJury,
  flags,
  reviewReplan,
} from './workflow-cli-executor-verify-gate.fixture';

mock.module('../task/task-resolver', () => ({
  resolveTaskWorkflowState: async () => ({ workflowStatus: 'verify_done' }),
}));
mock.module('./requirement-replan-guard', () => ({ requirementReplannedSince: async () => false }));
mock.module('./workflow-cli-executor-epilogue-artifact', () => ({
  harvestInvestigationOutput: async () => {},
  loadPhaseArtifact: async () => '# verify',
  validatePhaseArtifact: async () => ({ ok: true, severity: 0, summary: 'ok' }),
}));
mock.module('./workflow-cli-executor-epilogue-advance', () => ({
  advanceNoOutputPhase: async () => {},
  writeForwardAdvance: async () => {},
}));
mock.module('./plan-auto-approve', () => ({ maybeAutoApprovePlan: async () => null }));
mock.module('../memory/timeline', () => ({ appendEvent: async () => {} }));

const claims = await import('./publish/override/override-publish-claim');
const { runPhaseEpilogue } = await import('./workflow-cli-executor-epilogue');

const run = () =>
  runPhaseEpilogue({
    taskId: 895,
    transition: { role: 'verifier', outputFile: 'verify', nextStatus: 'completed' },
    session: { id: 7 },
    result: { success: true, output: '' },
    resolvedWorktreePath: 'C:\\work\\wt',
    language: 'ja',
    phaseStartedAt: new Date(),
  } as unknown as Parameters<typeof runPhaseEpilogue>[0]);

const notPublished = () => {
  expect(autoCommit).not.toHaveBeenCalled();
  expect(completeReview).not.toHaveBeenCalled();
};

beforeEach(() => {
  claims.resetOverridePublishClaims();
  flags.sessionCreatedAt = new Date(Date.now() - 60_000);
});

test('印が無ければエピローグは従来どおり公開する', async () => {
  expect((await run()).phaseStatus).toBe('completed');
  expect(autoCommit).toHaveBeenCalledTimes(1);
});

test('override の公開中はエピローグの入口からも待って譲る', async () => {
  const claim = claims.claimOverridePublish(895);
  let done = false;
  const epilogue = run().then((r) => {
    done = true;
    return r;
  });
  await new Promise((r) => setTimeout(r, 30));
  expect(done).toBe(false);
  expect(reviewReplan).not.toHaveBeenCalled();
  flags.liveTask = { workflowStatus: 'verify_done', haltReason: null };
  claim.settle();
  expect((await epilogue).phaseStatus).toBe('verify_done');
  notPublished();
});

test('差分審査中に上書きされたらエピローグの入口からも commit しない', async () => {
  fallbackJury.mockImplementation(async () => {
    flags.liveTask = { workflowStatus: 'verify_done', haltReason: null };
    claims.claimOverridePublish(895).settle();
    return { stop: false };
  });
  expect((await run()).phaseStatus).toBe('verify_done');
  expect(reviewReplan).toHaveBeenCalledTimes(1);
  notPublished();
});

// The write point refuses a hold whose baseline predates a resolution
// (review-hold.verifier-override.test.ts); here: every inquiry of this
// epilogue carries the value read when it started.
test('後処理の開始後の override では書かない: 開始時の解消記録を照会へ渡す', async () => {
  flags.resolvedId = 4;
  fallbackJury.mockImplementation(async () => {
    flags.resolvedId = 9;
    return { stop: false };
  });
  await run();
  expect(eligibility.mock.calls.length).toBeGreaterThanOrEqual(2);
  for (const [input] of eligibility.mock.calls) {
    expect(input.baseline).toEqual({ readable: true, resolvedId: 4, action: null });
  }
});
