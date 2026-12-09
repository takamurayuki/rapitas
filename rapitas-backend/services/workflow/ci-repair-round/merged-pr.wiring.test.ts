/**
 * merged-pr wiring テスト
 *
 * 本番の依存のまま `publishCiRepairFixBeforeVerify`（実装の終了）と
 * `AutoMergeWatcher.tick`（監視の周回）から呼び、マージ済みの CI 修正の回が
 * 完了に至ること、途中の失敗は監視の周回が拾い直すことを、実物の完了判定・停止ガード・
 * 保留と SQLite で固定する（task 1863）。GitHub と通知だけを偽にする。
 */
import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { installSqliteJuryHarness } from '../jury-review-run.sqlite.test-helpers';

const { db, dispose } = installSqliteJuryHarness();

const world = {
  merged: true,
  /** Transition cause whose write fails. */
  failCause: null as string | null,
  holdFails: false,
};

// The harness client, with the writes a test can break.
const transitions = new Proxy(db.workflowTransition, {
  get(target, prop) {
    if (prop === 'create') {
      return async (args: { data: { cause: string } }) => {
        if (args.data.cause === world.failCause) throw new Error('write failed');
        return target.create(args as never);
      };
    }
    return Reflect.get(target, prop);
  },
});
const prisma = new Proxy(db, {
  get(target, prop) {
    if (prop === 'workflowTransition') return transitions;
    if (prop === '$transaction' && world.holdFails) {
      return async () => {
        throw new Error('hold failed');
      };
    }
    const v = Reflect.get(target, prop);
    return typeof v === 'function' ? v.bind(target) : v;
  },
});
const noop = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
mock.module('../../../config/database', () => ({
  prisma,
  ensureDatabaseConnection: async () => {},
}));
mock.module('../../../config', () => ({
  prisma,
  ensureDatabaseConnection: async () => {},
  createLogger: () => noop,
  logger: noop,
  getDbProvider: () => 'sqlite',
  getInsensitiveMode: () => undefined,
  getProjectRoot: () => process.cwd(),
}));

let integrationId = 0;
mock.module('../../github/pr-link', () => ({
  resolveIntegrationId: async () => integrationId,
  linkAutoCreatedPr: async () => null,
}));
const readAuthoritativeMergeState = mock(async (_cwd: string, prNumber: number) => ({
  number: prNumber,
  state: world.merged ? 'MERGED' : 'OPEN',
  mergedAt: world.merged ? '2026-12-08T11:01:00Z' : null,
  baseRefName: 'develop',
}));
const mergeOps = await import('../../agents/orchestrator/git-operations/pr/pr-merge-ops');
mock.module('../../agents/orchestrator/git-operations/pr/pr-merge-ops', () => ({
  ...mergeOps,
  readAuthoritativeMergeState,
}));
mock.module('../auto-merge-notify', () => ({ notify: async () => {} }));
mock.module('../auto-merge-candidates', () => ({ findCandidates: async () => [] }));
mock.module('../auto-merge-baseline-drift', () => ({ checkBaselineDrift: async () => false }));
mock.module('../stale-pr-reaper', () => ({ reapStalePrs: async () => ({}) }));
mock.module('../pr-state-reconciler', () => ({ reconcilePrStates: async () => ({}) }));
mock.module('../github-outage/tick', () => ({ observeGithubOutageAndResume: async () => {} }));

const { publishCiRepairFixBeforeVerify } = await import('./ci-repair-publish');
const { settleMergedCiRepair } = await import('./merged-pr');
const { resetMergedSweepCooldowns } = await import('./merged-pr-sweep');
const { recordPublishWait, isPublishWaitOpen } =
  await import('../github-outage/publish-wait-records');
const { AutoMergeWatcher } = await import('../auto-merge-watcher');
const tick = () => AutoMergeWatcher.getInstance().tick();

let prNumber = 2030;

/** A verified task whose merged PR is in an open CI-repair round. */
async function seedRound(models = { verifier: 'claude-opus-5-5', implementer: 'claude-opus-5-5' }) {
  prNumber++;
  const task = await db.task.create({
    data: {
      title: 'merged during ci repair',
      status: 'in-progress',
      workflowStatus: 'in_progress',
      githubPrId: prNumber,
    },
  });
  const integration = await db.gitHubIntegration.create({
    data: {
      repositoryUrl: `https://github.com/acme/repo-${prNumber}`,
      repositoryName: 'repo',
      ownerName: 'acme',
    },
  });
  integrationId = integration.id;
  await db.gitHubPullRequest.create({
    data: {
      integrationId,
      prNumber,
      title: 'pr',
      state: 'open',
      headBranch: 'bugfix/t1-fix',
      baseBranch: 'develop',
      authorLogin: 'bot',
      url: 'https://github.com/acme/repo/pull/1',
      linkedTaskId: task.id,
      lastSyncedAt: new Date(),
    },
  });
  const config = await db.developerModeConfig.create({ data: { taskId: task.id } });
  let at = Date.now() - 60_000;
  for (const role of ['implementer', 'verifier'] as const) {
    const session = await db.agentSession.create({
      data: { configId: config.id, mode: `workflow-${role}`, status: 'completed' },
    });
    await db.agentExecution.create({
      data: {
        sessionId: session.id,
        command: role,
        status: 'completed',
        modelName: models[role],
        createdAt: new Date((at += 1000)),
        startedAt: new Date(at),
      },
    });
  }
  for (const cause of ['file_saved:verify', 'verify_awaiting_required_merge', 'ci_repair']) {
    await db.workflowTransition.create({
      data: {
        taskId: task.id,
        toStatus: 'in_progress',
        actor: 'system',
        cause,
        metadata: '{}',
        createdAt: new Date((at += 1000)),
      },
    });
  }
  return task.id;
}

const read = (id: number) => db.task.findUniqueOrThrow({ where: { id } });
const count = (taskId: number, cause: string) =>
  db.workflowTransition.count({ where: { taskId, cause } });

const autoMergeDefault = process.env.RAPITAS_DEFAULT_AUTO_MERGE_PR;
afterAll(async () => {
  if (autoMergeDefault === undefined) delete process.env.RAPITAS_DEFAULT_AUTO_MERGE_PR;
  else process.env.RAPITAS_DEFAULT_AUTO_MERGE_PR = autoMergeDefault;
  await dispose();
});
beforeEach(async () => {
  Object.assign(world, { merged: true, failCause: null, holdFails: false });
  process.env.RAPITAS_DEFAULT_AUTO_MERGE_PR = 'false';
  resetMergedSweepCooldowns();
  readAuthoritativeMergeState.mockClear();
  // Earlier cases must not be picked up by a later pass.
  await db.task.updateMany({ data: { status: 'done', workflowStatus: 'completed' } });
});

describe('実装の終了から', () => {
  test('実装終了の公開から完了まで到達する', async () => {
    const taskId = await seedRound();

    expect(await publishCiRepairFixBeforeVerify(taskId)).toBe(false);
    expect((await read(taskId)).workflowStatus).toBe('verify_done');
    await tick();

    const task = await read(taskId);
    expect([task.status, task.workflowStatus]).toEqual(['done', 'completed']);
    expect(await count(taskId, 'ci_repair_publish_failed')).toBe(0);
  });

  test('引き渡しは冪等', async () => {
    const taskId = await seedRound();

    expect(await settleMergedCiRepair(taskId)).toBe('handed_off');
    expect(await settleMergedCiRepair(taskId)).toBe('handed_off');
    await tick();
    await tick();

    expect(await count(taskId, 'ci_repair_pr_merged')).toBe(1);
    expect(await count(taskId, 'verify_awaiting_required_merge')).toBe(2);
    expect(await count(taskId, 'auto_merge_recovered')).toBe(1);
  });

  test('開いたままの PR は引き渡さない', async () => {
    const taskId = await seedRound();
    world.merged = false;

    expect(await settleMergedCiRepair(taskId)).toBe('not_merged');
    expect(await count(taskId, 'ci_repair_pr_merged')).toBe(0);
  });
});

describe('監視の周回', () => {
  const breaks: Array<[string, () => void]> = [
    ['マージの記録', () => (world.failCause = 'ci_repair_pr_merged')],
    ['公開待ちの解除', () => (world.failCause = 'publish_outage_closed')],
    ['保留の書き込み', () => (world.holdFails = true)],
  ];
  for (const [name, arrange] of breaks) {
    test(`途中の失敗は監視の周回で完了に至る（${name}）`, async () => {
      const taskId = await seedRound();
      await recordPublishWait(db, taskId, {
        stage: 'ci_repair',
        workflowStatus: 'in_progress',
        source: 'test',
      });
      arrange();

      expect(await publishCiRepairFixBeforeVerify(taskId)).toBe(false);
      expect((await read(taskId)).status).toBe('in-progress');
      expect((await read(taskId)).workflowStatus).toBe('in_progress');
      world.failCause = null;
      world.holdFails = false;
      await tick();

      expect((await read(taskId)).workflowStatus).toBe('completed');
      expect(await isPublishWaitOpen(db, taskId)).toBe(false);
    });
  }

  test('自動マージ無効でもマージ記録があれば完了する', async () => {
    const taskId = await seedRound();
    await db.task.update({ where: { id: taskId }, data: { workflowStatus: 'verify_done' } });

    await tick();
    expect((await read(taskId)).workflowStatus).toBe('verify_done');

    await db.workflowTransition.create({
      data: {
        taskId,
        toStatus: 'in_progress',
        actor: 'system',
        cause: 'ci_repair_pr_merged',
        metadata: JSON.stringify({ prNumber }),
      },
    });
    await tick();
    expect((await read(taskId)).workflowStatus).toBe('completed');
  });

  const busy: Array<[string, (taskId: number) => Promise<unknown>]> = [
    [
      '投入済み',
      (taskId) =>
        db.workflowQueueItem.create({
          data: { taskId, status: 'queued', currentPhase: 'implement' },
        }),
    ],
    [
      '実行中',
      async (taskId) => {
        const session = await db.agentSession.findFirstOrThrow({
          where: { config: { taskId } },
        });
        return db.agentExecution.create({
          data: { sessionId: session.id, command: 'x', status: 'running' },
        });
      },
    ],
    [
      '質問待ち',
      (taskId) =>
        db.task.update({ where: { id: taskId }, data: { workflowStatus: 'awaiting_question' } }),
    ],
  ];
  for (const [name, arrange] of busy) {
    test(`実行中や投入済みのタスクは回収しない（${name}）`, async () => {
      const taskId = await seedRound();
      await arrange(taskId);

      await tick();

      expect(await count(taskId, 'ci_repair_pr_merged')).toBe(0);
      expect(readAuthoritativeMergeState).not.toHaveBeenCalled();
    });
  }

  test('適格でない場合は人の保留になる', async () => {
    const taskId = await seedRound({
      verifier: 'claude-haiku-5-5',
      implementer: 'claude-opus-5-5',
    });

    await publishCiRepairFixBeforeVerify(taskId);
    await tick();

    const task = await read(taskId);
    expect(task.status).not.toBe('blocked');
    expect(task.workflowStatus).not.toBe('completed');
    expect(task.haltReason).toBeTruthy();
  });
});
