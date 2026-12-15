/**
 * github-outage — publishing again after the recovery (task 1732, acceptance 1 and 6)
 *
 * Drives the REAL resume loop over the real PR stage and settlement: after recovery the task is
 * published and proceeds; a gate failure or a block leaves it selectable and a later success
 * closes the wait; nothing completes or merges while the wait is open.
 */
import { describe, test, expect, beforeEach, mock, setSystemTime, spyOn } from 'bun:test';
import {
  installPublishHarness,
  useFakeStatusPage,
  resetWorld,
  linkOpenPr,
  causes,
  prisma,
  publisher,
  performAutoCommitAndPR,
  handleVerifyGateBlocked,
  seedTransition,
  world,
  OUTAGE,
  HEALTHY,
  TASK_ID,
} from './publish-harness';

installPublishHarness();
mock.module('../../publish/workflow-auto-commit-binding', () => ({
  publishBindingDrift: async () => null,
  resolvePublishWorktree: async () => {
    onResolveWorktree();
    return world.worktree;
  },
}));

const records = await import('../publish-wait-records');
const resume = await import('../publish-resume');
const { canContinueAutoMerge } = await import('../../auto-merge-task-guard');
const { verifierConfirmedForCompletion } = await import('../../verifier-completion-check');
const { completeMergedTask } = await import('../../blocked-retry-writes');
const { readAutoRunHold } = await import('../../auto-run/auto-run-hold-check');
const { attemptPrOnlyRecovery } = await import('../../blocked-pr-retry-recovery');

let tree = true;
// Runs inside the worktree lookup: "something arrived after the first check".
let onResolveWorktree = (): void => {};
const startVerifier = mock(async () => {});
const parked = () => records.isPublishWaitParked(prisma, TASK_ID);
const waitOpen = () => records.isPublishWaitOpen(prisma, TASK_ID);

/** A verified task whose push to the open PR failed during an outage. */
async function waitingTask(): Promise<void> {
  linkOpenPr();
  world.pushOk = false;
  world.status = OUTAGE;
  await performAutoCommitAndPR(TASK_ID, '# verify', { outageWait: { source: 'verify_http' } });
  world.pushes = 0;
  performAutoCommitAndPR.mockClear();
}

async function recover(): Promise<void> {
  await useFakeStatusPage();
  world.status = HEALTHY;
  world.pushOk = true;
}

beforeEach(async () => {
  resetWorld();
  tree = true;
  onResolveWorktree = () => {};
  startVerifier.mockClear();
  handleVerifyGateBlocked.mockClear();
  performAutoCommitAndPR.mockClear();
  await useFakeStatusPage();
  resume.registerPublishResumePublisher(publisher);
  resume._setPublishResumeDepsForTests({
    worktreeExists: () => true,
    isTreeClean: async () => tree,
    startVerifier,
  });
});

/** What can arrive between the first check and the publication. */
const arrivals = [
  ['除外', () => (world.task.autoRunExcluded = true)],
  ['停止', () => (world.executionStatus = 'cancelled')],
  ['レビュー保留', () => (world.task.haltReason = 'unresolved_dispute')],
  ['新しい実行', () => (world.executionStatus = 'running')],
] as const;

describe('待っている間', () => {
  beforeEach(waitingTask);

  test('マージも完了もしない（マージ済み扱いの回収も含む）', async () => {
    expect(await canContinueAutoMerge(TASK_ID)).toBe(false);
    expect(await canContinueAutoMerge(TASK_ID, { mergeLanded: true })).toBe(false);
    expect(await verifierConfirmedForCompletion(TASK_ID, 'merge_watcher')).toBe(false);
    expect(await verifierConfirmedForCompletion(TASK_ID, 'runner_recovery')).toBe(false);
    expect(await completeMergedTask(prisma as never, TASK_ID)).toBe(false);
  });

  test('自動実行の対象にしない', async () => {
    expect(await readAutoRunHold(prisma as never, TASK_ID)).toEqual({
      held: true,
      reason: 'publish_outage_wait',
    });
  });

  test('障害が続くうちは公開しない', async () => {
    await resume.resumePublishWaits();
    expect(performAutoCommitAndPR).not.toHaveBeenCalled();
  });

  test('状態の API が読めないうちは公開しない', async () => {
    await useFakeStatusPage();
    world.status = null;
    await resume.resumePublishWaits();
    expect(performAutoCommitAndPR).not.toHaveBeenCalled();
  });
});

describe('復旧後', () => {
  beforeEach(async () => {
    await waitingTask();
    await recover();
  });

  test('やり直して公開し、待ちを閉じてマージ待ちへ進む', async () => {
    await resume.resumePublishWaits();
    expect(world.pushes).toBe(1);
    expect(await waitOpen()).toBe(false);
    expect(world.task.status).toBe('in-progress');
    expect(causes().at(-1)).toBe('verify_awaiting_required_merge');
    expect(await canContinueAutoMerge(TASK_ID)).toBe(true);
  });

  test('公開前のマージ待ちが再開と同時刻でも、公開後に新しい待ちを記録する', async () => {
    const mergeHold = 'verify_awaiting_required_merge';
    const now = new Date();
    seedTransition(mergeHold, { createdAt: now });
    setSystemTime(now);
    try {
      await resume.resumePublishWaits();
      expect(world.pushes).toBe(1);
      expect(await waitOpen()).toBe(false);
      expect(causes().filter((cause) => cause === mergeHold)).toHaveLength(2);
      expect(causes().slice(-2)).toEqual(['publish_outage_closed', mergeHold]);
    } finally {
      setSystemTime();
    }
  });

  test('監視役の待ち一覧に残っていても再開する', async () => {
    const state = await import('../state');
    state.getOutageState().waiting[String(TASK_ID)] = { taskId: TASK_ID } as never;
    await resume.resumePublishWaits();
    expect(world.pushes).toBe(1);
  });

  test('同時に2回呼んでも公開は1回', async () => {
    await Promise.all([resume.resumePublishWaits(), resume.resumePublishWaits()]);
    expect(performAutoCommitAndPR).toHaveBeenCalledTimes(1);
  });

  test('対象外にされたタスクは公開しない', async () => {
    world.task.autoRunExcluded = true;
    await resume.resumePublishWaits();
    expect(performAutoCommitAndPR).not.toHaveBeenCalled();
  });

  test('停止されたタスクは公開しない', async () => {
    world.executionStatus = 'cancelled';
    await resume.resumePublishWaits();
    expect(performAutoCommitAndPR).not.toHaveBeenCalled();
  });

  test('人が状態を動かしたタスクは公開せず、選び直せる', async () => {
    seedTransition('manual_status_change');
    await resume.resumePublishWaits();
    expect(performAutoCommitAndPR).not.toHaveBeenCalled();
    expect((await readAutoRunHold(prisma as never, TASK_ID)).held).toBe(false);
  });

  test('待ちと同じ時刻の後の手動操作でも、公開せず選び直せる', async () => {
    const wait = world.transitions.findLast((t) => t.cause === 'publish_outage_wait');
    seedTransition('manual_status_change', { createdAt: wait?.createdAt });
    expect(await parked()).toBe(false);
    expect((await readAutoRunHold(prisma as never, TASK_ID)).held).toBe(false);
    await resume.resumePublishWaits();
    expect(world.pushes).toBe(0);
  });

  for (const [name, arrive] of arrivals) {
    test(`確認の後、公開の準備中に${name}が届いたら公開しない`, async () => {
      onResolveWorktree = () => void arrive();
      await resume.resumePublishWaits();
      expect(world.pushes).toBe(0);
      expect(await waitOpen()).toBe(true);
    });

    test(`検証ゲートの実行中に${name}が届いたら push しない`, async () => {
      const real = performAutoCommitAndPR.getMockImplementation()!;
      performAutoCommitAndPR.mockImplementationOnce(async (...args) => {
        arrive();
        return real(...args);
      });
      await resume.resumePublishWaits();
      expect(world.pushes).toBe(0);
      expect(await waitOpen()).toBe(true);
      expect(world.task.status).toBe('in-progress');
    });
  }

  test('検証ゲートで差し戻されたら選び直せて、後の公開成功で閉じる', async () => {
    performAutoCommitAndPR.mockImplementationOnce(async () => ({
      verificationBlocked: true,
      error: 'lint=NG',
    }));
    handleVerifyGateBlocked.mockImplementationOnce(async () => {
      world.task.workflowStatus = 'plan_approved';
      return {};
    });
    await resume.resumePublishWaits();
    expect(handleVerifyGateBlocked).toHaveBeenCalledTimes(1);
    expect(await parked()).toBe(false);
    expect(await waitOpen()).toBe(true);
    expect((await readAutoRunHold(prisma as never, TASK_ID)).held).toBe(false);

    await performAutoCommitAndPR(TASK_ID, '# verify', { outageWait: { source: 'verify_cli' } });
    expect(await waitOpen()).toBe(false);
  });

  test('障害でない push の失敗は blocked になり、再試行の成功で閉じる', async () => {
    world.pushOk = false;
    await resume.resumePublishWaits();
    expect(world.task.status).toBe('blocked');
    expect(await parked()).toBe(false);
    expect(await waitOpen()).toBe(true);

    world.pushOk = true;
    expect(await attemptPrOnlyRecovery(TASK_ID)).toBe('completed');
    expect(await waitOpen()).toBe(false);
  });

  test('検証できなかった結果は、そのまま残して待ちも開いたまま', async () => {
    performAutoCommitAndPR.mockImplementationOnce(async () => {
      world.task.status = 'blocked';
      return { verificationBlocked: true, verificationUnverifiable: true };
    });
    await resume.resumePublishWaits();
    expect(handleVerifyGateBlocked).not.toHaveBeenCalled();
    expect(await waitOpen()).toBe(true);
    expect(await parked()).toBe(false);
  });

  test('公開する worktree が無ければ理由を1件記録して blocked にする', async () => {
    resume._setPublishResumeDepsForTests({ worktreeExists: () => false });
    await resume.resumePublishWaits();
    await resume.resumePublishWaits();
    expect(world.task.status).toBe('blocked');
    const reasons = world.transitions.filter((row) => row.cause === 'verify_pr_not_created');
    expect(reasons).toHaveLength(1);
    expect(reasons[0]).toMatchObject({ fromStatus: 'verify_done', toStatus: 'verify_done' });
    expect(JSON.parse(reasons[0].metadata)).toMatchObject({
      publishResume: true,
      reason: '公開する worktree が見つかりません',
      taskStatusFrom: 'in-progress',
      taskStatusTo: 'blocked',
    });
    expect(await waitOpen()).toBe(true);
    expect(await parked()).toBe(false);
    expect(performAutoCommitAndPR).not.toHaveBeenCalled();
  });

  test('段階的完了が無ければ、公開後に完了する', async () => {
    world.awaitStaged = false;
    await resume.resumePublishWaits();
    expect(world.task.status).toBe('done');
    expect(causes()).toContain('verify_passed');
  });

  test('完了の直前に別の経路が状態を変えたら、完了を記録しない', async () => {
    world.awaitStaged = false;
    const real = prisma.task.updateMany;
    const update = spyOn(prisma.task, 'updateMany').mockImplementation(async (args) => {
      if (args.data?.workflowStatus === 'completed') world.task.workflowStatus = 'plan_approved';
      return real(args);
    });
    await resume.resumePublishWaits();
    update.mockRestore();
    expect(world.task.status).toBe('in-progress');
    expect(causes()).not.toContain('verify_passed');
  });

  test('また障害になったら、何も書かずに待ち続ける', async () => {
    performAutoCommitAndPR.mockImplementationOnce(async () => ({ outageWait: 'waiting' as const }));
    await resume.resumePublishWaits();
    expect(await parked()).toBe(true);
    expect(world.task.status).toBe('in-progress');
  });
});

describe('上書き公開の再開', () => {
  const override = {
    binding: { verifySha256: 'sha-v', diffFingerprint: 'fp', worktreePath: 'C:/fake/wt' },
    hold: { reason: 'unresolved_dispute' as const, detail: 'd', findings: [] },
  };
  beforeEach(async () => {
    linkOpenPr();
    world.pushOk = false;
    world.status = OUTAGE;
    await performAutoCommitAndPR(TASK_ID, '# verify', {
      outageWait: { source: 'review_override', override },
    });
    world.pushes = 0;
    await recover();
  });

  test('認めた内容のままなら公開する', async () => {
    await resume.resumePublishWaits();
    expect(world.pushes).toBe(1);
    expect(await waitOpen()).toBe(false);
  });

  for (const [name, change] of [
    ['commit の tree が変わった', () => (world.tree = 'tree-2')],
    ['verify.md が変わった', () => (world.verifySha = 'sha-other')],
    ['未コミットの変更がある', () => (tree = false)],
  ] as const) {
    test(`${name}ら人の確認に戻し、push しない`, async () => {
      change();
      await resume.resumePublishWaits();
      expect(world.pushes).toBe(0);
      expect(world.task.haltReason).toBeTruthy();
      expect(await waitOpen()).toBe(true);
    });
  }
});

describe('CI 修理の待ちの再開', () => {
  const git = {
    pushError: null as string | null,
    fetchFails: false,
    mergeFails: false,
    preSaveFails: false,
    inRound: true,
    prMerged: false,
  };
  let onTarget = (): void => {};
  mock.module('../../ci-repair-round/publish-default-deps', () => ({
    releaseQueueItemForOutage: async () => {},
    loadDefaultDeps: async () => ({
      readRound: async () => ({ inRound: git.inRound, failedHeadSha: 'f'.repeat(40) }),
      isCancelled: async () => false,
      resolveTarget: async () => {
        onTarget();
        return { prNumber: 7, branch: 'b', cwd: 'C:/fake/wt', baseBranch: 'develop' };
      },
      listChanges: async () => (git.preSaveFails ? ['a.ts'] : []),
      preSave: async () => ({ ok: false, summary: 'secret found' }),
      git: async (args: string[]) => {
        if (args[0] === 'merge') {
          if (git.mergeFails && args[1] !== '--abort') throw new Error('conflict');
          return '';
        }
        if (args[0] === 'fetch') {
          if (git.fetchFails) throw new Error('could not resolve host');
          return '';
        }
        if (args[1] === '--abbrev-ref') return 'b';
        return args[1] === 'HEAD' || !git.pushError ? 'a'.repeat(40) : 'f'.repeat(40);
      },
      push: async () => {
        world.pushes++;
        return git.pushError ? { success: false, error: git.pushError } : { success: true };
      },
      record: async (i: { cause: string }) => seedTransition(i.cause),
      readWorkflowStatus: async () => 'in_progress',
      settleMergedPr: async () => (git.prMerged ? 'handed_off' : 'not_merged'),
      block: async () => {
        world.task.status = 'blocked';
      },
    }),
  }));

  beforeEach(async () => {
    git.pushError = null;
    git.fetchFails = false;
    git.mergeFails = false;
    git.preSaveFails = false;
    git.inRound = true;
    git.prMerged = false;
    onTarget = () => {};
    world.task.workflowStatus = 'in_progress';
    await records.recordPublishWait(prisma, TASK_ID, {
      stage: 'ci_repair',
      workflowStatus: 'in_progress',
      source: 'ci_repair_publish',
    });
  });

  test('push できたら待ちを閉じて検証担当へ進む', async () => {
    await resume.resumePublishWaits();
    expect(await waitOpen()).toBe(false);
    expect(startVerifier).toHaveBeenCalledTimes(1);
  });

  for (const [name, arrive] of arrivals) {
    test(`確認の後に${name}が届いたら push せず、検証担当も起こさない`, async () => {
      // The push step only runs when the local head differs from the remote one.
      git.pushError = 'unused';
      onTarget = () => void arrive();
      await resume.resumePublishWaits();
      expect(world.pushes).toBe(0);
      expect(startVerifier).not.toHaveBeenCalled();
      expect(await waitOpen()).toBe(true);
    });
  }

  test('また障害で失敗したら待ち続ける', async () => {
    git.pushError = 'remote: Internal Server Error';
    // The page reads healthy at the start of the pass and in outage when the push fails.
    const pages = [HEALTHY, HEALTHY, OUTAGE];
    const gate = await import('../gate');
    gate._setGithubOutageDepsForTests({ fetchStatus: async () => pages.shift() ?? OUTAGE });
    await resume.resumePublishWaits();
    expect(await parked()).toBe(true);
    expect(startVerifier).not.toHaveBeenCalled();
    expect(world.task.status).toBe('in-progress');
  });

  test('再開時にマージ済みならブロックしない', async () => {
    git.fetchFails = true;
    git.prMerged = true;
    await resume.resumePublishWaits();
    expect(world.task.status).toBe('in-progress');
    expect(startVerifier).not.toHaveBeenCalled();
  });

  test('障害でないのに git が読めなければ blocked にする', async () => {
    git.fetchFails = true;
    await resume.resumePublishWaits();
    expect(world.task.status).toBe('blocked');
    expect(startVerifier).not.toHaveBeenCalled();
  });

  for (const [name, arrange] of [
    [
      'push が拒否されて取り込みも衝突した',
      () => Object.assign(git, { pushError: '! [rejected] (non-fast-forward)', mergeFails: true }),
    ],
    ['保存前の検査に落ちた', () => (git.preSaveFails = true)],
    ['CI 修理の回ではなくなった', () => (git.inRound = false)],
  ] as const) {
    test(`${name}ときは blocked にし、検証担当を起こさない`, async () => {
      arrange();
      await resume.resumePublishWaits();
      expect(world.task.status).toBe('blocked');
      expect(startVerifier).not.toHaveBeenCalled();
    });
  }

  test('障害でない失敗は blocked にし、検証担当を起こさない', async () => {
    git.pushError = 'remote: Internal Server Error';
    await resume.resumePublishWaits();
    expect(world.task.status).toBe('blocked');
    expect(await parked()).toBe(false);
    expect(startVerifier).not.toHaveBeenCalled();
  });
});
