/**
 * merged-pr wiring テスト
 *
 * 本番の依存のまま `publishCiRepairFixBeforeVerify`（実装の終了）と
 * `AutoMergeWatcher.tick`（監視の周回）から呼び、マージ済みの CI 修正の回が
 * 完了に至ること、途中の失敗は監視の周回が拾い直すことを、実物の完了判定・停止ガード・
 * 保留と SQLite で固定する（task 1863）。GitHub と通知だけを偽にする。
 */
import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import {
  count,
  db,
  dispose,
  prNumber,
  read,
  readAuthoritativeMergeState,
  seedRound,
  world,
} from './merged-pr.test-support';

mock.module('../github-outage/tick', () => ({ observeGithubOutageAndResume: async () => {} }));

const { publishCiRepairFixBeforeVerify } = await import('./ci-repair-publish');
const { settleMergedCiRepair } = await import('./merged-pr');
const { resetMergedSweepCooldowns } = await import('./merged-pr-sweep');
const { recordPublishWait, isPublishWaitOpen } =
  await import('../github-outage/publish-wait-records');
const { AutoMergeWatcher } = await import('../auto-merge-watcher');
const tick = () => AutoMergeWatcher.getInstance().tick();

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
