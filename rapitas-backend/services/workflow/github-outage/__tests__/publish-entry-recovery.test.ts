/**
 * github-outage — the other publication entry points during an outage (task 1732, acceptance 2)
 *
 * Drives the REAL CI-repair publication (with its production deps), the REAL PR-only retry of a
 * blocked task and the REAL review-override publication over fake git / push / gh.
 */
import { describe, test, expect, beforeEach, mock } from 'bun:test';
import {
  installPublishHarness,
  useFakeStatusPage,
  resetWorld,
  linkOpenPr,
  causes,
  prisma,
  publisher,
  seedTransition,
  handleVerifyGateBlocked,
  world,
  OUTAGE,
  HEALTHY,
  TASK_ID,
} from './publish-harness';

installPublishHarness();

const LOCAL = 'a'.repeat(40);
const REMOTE = 'f'.repeat(40);
const repo = { pushError: null as string | null, fetchFails: false, remote: REMOTE };
mock.module('../../ci-repair-round/round-state', () => ({
  readCiRepairRound: async () => ({ inRound: true, failedHeadSha: REMOTE }),
  CI_REPAIR_CAUSE: 'ci_repair',
  AWAITING_MERGE_CAUSE: 'verify_awaiting_required_merge',
  CI_REPAIR_FIX_PUSHED_CAUSE: 'ci_repair_fix_pushed',
  CI_REPAIR_NO_DIFF_CAUSE: 'ci_repair_no_diff',
  CI_REPAIR_PUBLISH_FAILED_CAUSE: 'ci_repair_publish_failed',
}));
mock.module('../../ci-repair-round/publish-target', () => ({
  resolvePublishTarget: async () => ({
    prNumber: 7,
    branch: 'feature/x',
    cwd: 'C:/fake/wt',
    baseBranch: 'develop',
  }),
  defaultGitRunner: async (args: string[]) => {
    if (args[0] === 'fetch') {
      if (repo.fetchFails) throw new Error('could not resolve host');
      return '';
    }
    if (args[1] === '--abbrev-ref') return 'feature/x';
    return args[1] === 'HEAD' ? LOCAL : repo.remote;
  },
}));
mock.module('../../ci-repair-round/presave-checks', () => ({
  listWorkingTreeChanges: async () => [],
  runPreSaveChecks: async () => ({ ok: true, summary: 'ok' }),
  saveTaskWorkLocally: async () => ({ success: true }),
}));
mock.module('../../ci-repair-round/existing-pr-push', () => ({
  pushExistingPrBranch: async () => {
    if (repo.pushError) return { success: false, error: repo.pushError };
    repo.remote = LOCAL;
    return { success: true };
  },
}));
mock.module('../../ci-repair-round/no-diff-recovery/recovery', () => ({
  recoverCiNoDiff: async () => ({ recovered: false }),
  resumeRecoveryHold: async () => false,
}));
mock.module('../../../agents/agent-orchestrator', () => ({
  AgentOrchestrator: { getInstance: () => ({}) },
}));

const records = await import('../publish-wait-records');
const { publishCiRepairFixBeforeVerify } = await import('../../ci-repair-round/ci-repair-publish');
const { runPostProcessing } = await import('../../workflow-cli-executor-postprocess');
const { attemptPrOnlyRecovery } = await import('../../blocked-pr-retry-recovery');
const { publishAfterReviewOverride } = await import('../../review-hold-publish');

const waitOpen = () => records.isPublishWaitOpen(prisma, TASK_ID);
const parked = () => records.isPublishWaitParked(prisma, TASK_ID);

beforeEach(async () => {
  resetWorld();
  Object.assign(repo, { pushError: null, fetchFails: false, remote: REMOTE });
  handleVerifyGateBlocked.mockClear();
  await useFakeStatusPage();
  linkOpenPr();
});

describe('CI 修理の push（実装担当の直後）', () => {
  beforeEach(() => {
    world.task.workflowStatus = 'in_progress';
    world.queue = [{ taskId: TASK_ID, status: 'running', currentPhase: 'advancing' }];
    repo.pushError = 'remote: Internal Server Error';
  });

  test('障害中は blocked にせず待ち、検証担当を起こさずキューを手放す', async () => {
    world.status = OUTAGE;
    expect(await publishCiRepairFixBeforeVerify(TASK_ID)).toBe(false);
    expect(world.task.status).toBe('in-progress');
    expect(causes()).not.toContain('ci_repair_publish_failed');
    expect(world.queue[0]).toMatchObject({ status: 'completed', currentPhase: 'awaiting_ci' });
    expect(await parked()).toBe(true);
  });

  test('fetch の失敗も障害中は待つ', async () => {
    repo.pushError = null;
    repo.fetchFails = true;
    world.status = OUTAGE;
    expect(await publishCiRepairFixBeforeVerify(TASK_ID)).toBe(false);
    expect(world.task.status).toBe('in-progress');
    expect(await parked()).toBe(true);
  });

  for (const [name, status] of [
    ['障害でないとき', HEALTHY],
    ['状態の API が読めないとき', null],
  ] as const) {
    test(`${name}の push の失敗は、今までどおり blocked`, async () => {
      world.status = status;
      expect(await publishCiRepairFixBeforeVerify(TASK_ID)).toBe(false);
      expect(world.task.status).toBe('blocked');
      expect(causes()).toContain('ci_repair_publish_failed');
      expect(await waitOpen()).toBe(false);
    });
  }

  test('待ちを閉じる書き込みが失敗しても、push できた回は検証担当へ進む', async () => {
    const { loadDefaultDeps } = await import('../../ci-repair-round/publish-default-deps');
    const deps = await loadDefaultDeps();
    repo.pushError = null;
    const closeOutageWait = async () => {
      throw new Error('db');
    };
    expect(await publishCiRepairFixBeforeVerify(TASK_ID, { ...deps, closeOutageWait })).toBe(true);
  });

  test('実装担当の後処理を通しても、検証担当を起こさず待ちの形が残る', async () => {
    world.status = OUTAGE;
    const advanceWorkflow = mock(async () => ({}) as never);
    await runPostProcessing({
      taskId: TASK_ID,
      transition: { role: 'implementer', outputFile: null, nextStatus: 'in_progress' } as never,
      session: { id: 1 },
      language: 'ja',
      effectiveSuccess: true,
      phaseStatus: 'in_progress',
      isInvestigationPhase: false,
      advanceWorkflow,
      selfCheckHandoff: async () => 'proceed',
      publishCiRepairFix: (id) => publishCiRepairFixBeforeVerify(id),
    });
    expect(advanceWorkflow).not.toHaveBeenCalled();
    expect(await parked()).toBe(true);
  });

  test('後で push できれば待ちが閉じ、検証担当へ進む', async () => {
    world.status = OUTAGE;
    await publishCiRepairFixBeforeVerify(TASK_ID);
    repo.pushError = null;
    expect(await publishCiRepairFixBeforeVerify(TASK_ID)).toBe(true);
    expect(await waitOpen()).toBe(false);
  });
});

describe('blocked になったタスクの PR だけの再試行', () => {
  beforeEach(() => {
    world.task.status = 'blocked';
    world.prs = [];
  });

  test('障害中の失敗は再試行の回数を使わず、待ちの形に戻す', async () => {
    world.createOk = false;
    world.status = OUTAGE;
    expect(await attemptPrOnlyRecovery(TASK_ID)).toBe('held');
    expect(world.task.status).toBe('in-progress');
    expect(causes()).not.toContain('pr_retry_lightweight');
    expect(causes()).not.toContain('blocked_auto_retry');
    expect(await parked()).toBe(true);
  });

  test('障害でないときの失敗は、今までどおり failed', async () => {
    world.createOk = false;
    expect(await attemptPrOnlyRecovery(TASK_ID)).toBe('failed');
    expect(await waitOpen()).toBe(false);
  });

  test('待ちが開いたまま PR があっても、公開せずに完了しない', async () => {
    linkOpenPr();
    seedTransition('publish_outage_wait', { metadata: '{"stage":"verify"}' });
    world.pushOk = false;
    expect(await attemptPrOnlyRecovery(TASK_ID)).toBe('failed');
    expect(world.task.workflowStatus).toBe('verify_done');
    expect(await waitOpen()).toBe(true);
  });

  test('再試行の公開が成功すると、待ちが閉じる', async () => {
    seedTransition('publish_outage_wait', { metadata: '{"stage":"verify"}' });
    linkOpenPr();
    expect(await attemptPrOnlyRecovery(TASK_ID)).not.toBe('failed');
    expect(world.pushes).toBe(1);
    expect(await waitOpen()).toBe(false);
  });
});

describe('レビュー保留を人が上書きした後の公開', () => {
  const ctx = {
    binding: { verifySha256: 'sha-v', diffFingerprint: 'fp', worktreePath: 'C:/fake/wt' },
    hold: { reason: 'unresolved_dispute' as const, detail: 'd', findings: [] },
  };
  mock.module('../../publish/workflow-auto-commit-binding', () => ({
    publishBindingDrift: async () => null,
    resolvePublishWorktree: async () => world.worktree,
  }));
  const publish = () => publishAfterReviewOverride(TASK_ID, '# verify', ctx, publisher);

  test('障害中の失敗は待ちになり、上書きの対象と commit の tree を残す', async () => {
    world.pushOk = false;
    world.status = OUTAGE;
    expect(await publish()).toBe('held_for_merge');
    expect(world.task.status).toBe('in-progress');
    expect(causes()).not.toContain('verify_publication_failed');
    expect(handleVerifyGateBlocked).not.toHaveBeenCalled();
    const wait = await records.readOpenPublishWait(prisma, TASK_ID);
    expect(wait?.metadata.override?.committedTreeIdentity).toBe('tree-1');
    expect(wait?.metadata.override?.binding).toEqual(ctx.binding);
  });

  test('障害でないときの PR 作成の失敗は、今までどおり pr_not_created', async () => {
    world.prs = [];
    world.createOk = false;
    expect(await publish()).toBe('pr_not_created');
    expect(world.task.status).toBe('blocked');
    expect(await waitOpen()).toBe(false);
    const blocks = world.transitions.filter((row) => row.cause === 'verify_pr_not_created');
    expect(blocks).toHaveLength(1);
    expect(JSON.parse(blocks[0].metadata as string)).toMatchObject({
      reviewOverride: true,
      taskStatusFrom: 'in-progress',
      taskStatusTo: 'blocked',
    });
  });
});
