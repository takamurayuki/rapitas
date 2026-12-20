/**
 * github-outage — the verify-save entry points during an outage (task 1732, acceptance 2)
 *
 * Drives the REAL runVerifyCommitPrPipeline and the REAL resolveVerifyPhaseStatus over the real
 * PR stage: during an outage a failed push / PR creation neither blocks the task nor spends a
 * repair or retry; without an outage the behaviour is the one before this task.
 */
import { describe, test, expect, beforeEach, mock, spyOn } from 'bun:test';
import {
  installPublishHarness,
  useFakeStatusPage,
  resetWorld,
  linkOpenPr,
  causes,
  handleVerifyGateBlocked,
  prisma,
  world,
  OUTAGE,
  HEALTHY,
  TASK_ID,
} from './publish-harness';

installPublishHarness();

// Without a mock the diff decides (#2056); the task here changes no screen file.
mock.module('../../screen-mock/screen-diff-check', () => ({
  checkScreenDiff: async () => ({ kind: 'none' }),
}));

const receipt = { taskId: TASK_ID };
const completeReview = mock(async () => ({ committed: true, reason: 'verify_passed' }));
mock.module('../../requirement-replan-commit', () => ({
  assertReviewedTaskCurrent: async () => {},
  completeReviewedTask: completeReview,
}));
mock.module('../../requirement-replan-service', () => ({
  attemptRequirementReplan: async () => ({
    committed: false,
    reason: 'no_mismatch',
    completionReceipt: receipt,
  }),
}));
mock.module('../../completion-gate', () => ({
  evaluateCompletionGate: async () => ({ allow: true, reason: 'real diff' }),
  shouldDeferCompletionForCi: () => true,
}));
mock.module('../../automation-policy', () => ({ resolveLandingMode: () => 'pr' }));
mock.module('../../verify-self-repair', () => ({
  hasFreshVerifyRejection: async () => false,
  attemptVerifyRepair: async () => ({ bounced: false, stale: false }),
}));
mock.module('../../verify-fallback-jury-gate', () => ({
  runFallbackJuryGate: async () => ({ stop: false }),
}));
mock.module('../../../github/agent-created-pr-adoption', () => ({
  adoptAgentCreatedPr: async () => false,
}));
const handlers = '../../../../routes/workflow/handlers/file-save';
mock.module(`${handlers}/verify-commit-pr-gate-blocked`, () => ({ handleVerifyGateBlocked }));
mock.module(`${handlers}/verify-commit-pr-side-effects`, () => ({
  runVerifyCompletionSideEffects: () => {},
}));

const { runVerifyCommitPrPipeline } =
  await import('../../../../routes/workflow/handlers/file-save/verify-commit-pr-pipeline');
const { resolveVerifyPhaseStatus } = await import('../../workflow-cli-executor-verify-gate');

const http = () =>
  runVerifyCommitPrPipeline({
    taskId: TASK_ID,
    savedContent: '# verify',
    preferredBaseBranchForVerify: null,
    completionReceipt: receipt as never,
  });
const cli = () =>
  resolveVerifyPhaseStatus({
    taskId: TASK_ID,
    transition: { role: 'verifier', outputFile: 'verify', nextStatus: 'completed' },
    session: { id: 7 },
    currentWfStatus: 'verify_done',
    fileContent: '# verify',
    validation: { ok: true, severity: 0, summary: 'ok', missingSections: [] },
    resolvedWorktreePath: 'C:/fake/wt',
  } as never);

const records = await import('../publish-wait-records');
const waitOpen = () => records.isPublishWaitOpen(prisma, TASK_ID);

const SPENT = [
  'verify_pr_not_created',
  'ci_repair',
  'blocked_auto_retry',
  'pr_retry_lightweight',
  'verify_publication_failed',
];
const expectWaiting = () => {
  expect(world.task.status).toBe('in-progress');
  expect(world.task.workflowStatus).toBe('verify_done');
  expect(causes()).toContain('publish_outage_wait');
  expect(causes()).toContain('verify_awaiting_required_merge');
  expect(causes().filter((c) => SPENT.includes(c))).toEqual([]);
  expect(handleVerifyGateBlocked).not.toHaveBeenCalled();
  expect(completeReview).not.toHaveBeenCalled();
};

beforeEach(async () => {
  resetWorld();
  completeReview.mockClear();
  handleVerifyGateBlocked.mockClear();
  await useFakeStatusPage();
});

test('CLI は障害待ちが確定したら既存 PR を照会せずに保留する', async () => {
  linkOpenPr();
  world.pushOk = false;
  world.status = OUTAGE;
  const helpers = await import('../../workflow-cli-executor-helpers');
  const lookup = spyOn(helpers, 'taskHasLinkedPr');
  try {
    await cli();
    expect(lookup).not.toHaveBeenCalled();
    expectWaiting();
  } finally {
    lookup.mockRestore();
  }
});

for (const [name, run] of [
  ['HTTP の verify 保存', http],
  ['CLI の verify 後処理', cli],
] as const) {
  describe(name, () => {
    for (const hasPr of [true, false]) {
      const what = hasPr ? '開いた PR への push' : 'PR 作成';

      test(`障害中の ${what} の失敗は、blocked にも回数の消費にもならず待つ`, async () => {
        if (hasPr) linkOpenPr();
        world.pushOk = false;
        world.createOk = false;
        world.status = OUTAGE;
        await run();
        expectWaiting();
      });
    }

    test('待ちの記録を書けなければ、開いた PR があっても完了せず pr_not_created', async () => {
      linkOpenPr();
      world.pushOk = false;
      world.status = OUTAGE;
      const real = prisma.workflowTransition.create;
      const create = spyOn(prisma.workflowTransition, 'create').mockImplementation(async (args) => {
        if (args.data?.cause === 'publish_outage_wait') throw new Error('db');
        return real(args);
      });
      await run();
      create.mockRestore();
      expect(world.task.status).toBe('blocked');
      expect(causes()).toContain('verify_pr_not_created');
      expect(completeReview).not.toHaveBeenCalled();
    });

    test('保留の直前に別の経路が状態を変えたら、blocked にも完了にもせず待ちを残す', async () => {
      linkOpenPr();
      world.pushOk = false;
      world.status = OUTAGE;
      const real = prisma.workflowTransition.create;
      const create = spyOn(prisma.workflowTransition, 'create').mockImplementation(async (args) => {
        const row = await real(args);
        if (args.data?.cause === 'publish_outage_wait') {
          Object.assign(world.task, { status: 'todo', workflowStatus: 'plan_approved' });
        }
        return row;
      });
      await run();
      create.mockRestore();
      expect(world.task).toMatchObject({ status: 'todo', workflowStatus: 'plan_approved' });
      expect(causes()).not.toContain('verify_awaiting_required_merge');
      expect(causes().filter((c) => SPENT.includes(c))).toEqual([]);
      expect(completeReview).not.toHaveBeenCalled();
      expect(await waitOpen()).toBe(true);
    });

    test('同じ失敗がもう一度来ても、保留の記録は増えず blocked にもならない', async () => {
      linkOpenPr();
      world.pushOk = false;
      world.status = OUTAGE;
      await run();
      await run();
      expectWaiting();
      expect(causes().filter((c) => c === 'verify_awaiting_required_merge')).toHaveLength(1);
    });

    test('障害でないときの PR 作成の失敗は、今までどおり blocked', async () => {
      world.createOk = false;
      world.status = HEALTHY;
      await run();
      expect(world.task.status).toBe('blocked');
      expect(causes()).toContain('verify_pr_not_created');
      expect(await waitOpen()).toBe(false);
    });

    test('障害でないときの、開いた PR への push の失敗は、今までどおり blocked にしない', async () => {
      linkOpenPr();
      world.pushOk = false;
      world.status = HEALTHY;
      await run();
      expect(world.task.status).not.toBe('blocked');
      expect(await waitOpen()).toBe(false);
    });

    test('状態の API が読めないときの PR 作成の失敗は、今までどおり blocked', async () => {
      world.createOk = false;
      world.status = null;
      await run();
      expect(world.task.status).toBe('blocked');
      expect(await waitOpen()).toBe(false);
    });
  });
}
