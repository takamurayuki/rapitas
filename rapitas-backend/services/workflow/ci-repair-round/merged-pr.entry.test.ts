/**
 * merged-pr 本番の入口テスト
 *
 * PR がマージ済みの CI 修正の回を、本番の呼び出し元から通す（task 1863）:
 * 実装担当の後処理 `runPostProcessing`（公開の依存は差し替えない）と、障害からの再開を
 * 起こす監視の `observeGithubOutageAndResume`。どちらもブロックせず検証担当を起こさず、
 * マージ完了に至ることを固定する。偽にするのは GitHub・状態ページ・通知・サイクルログだけ。
 */
import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { count, db, dispose, read, seedRound, world } from './merged-pr.test-support';

// The completion's outcome evaluation is out of scope here; keep the real one off.
mock.module('../completion-outcome', () => ({ recordCompletionOutcome: async () => {} }));
mock.module('../../observability', () => ({
  logCycleEvent: () => {},
  getCycleLogFilePath: () => 'unused',
}));

const { runPostProcessing } = await import('../workflow-cli-executor-postprocess');
const { observeGithubOutageAndResume } = await import('../github-outage/tick');
const gate = await import('../github-outage/gate');
const { _resetGithubOutageStateForTests } = await import('../github-outage/state');
const { recordPublishWait, isPublishWaitOpen } =
  await import('../github-outage/publish-wait-records');
const { recoverMergedTasks } = await import('../auto-merge-recovery');

const saved = {
  dataDir: process.env.RAPITAS_DATA_DIR,
  autoMerge: process.env.RAPITAS_DEFAULT_AUTO_MERGE_PR,
};
const restore = (key: string, value: string | undefined) => {
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
};
afterAll(async () => {
  restore('RAPITAS_DATA_DIR', saved.dataDir);
  restore('RAPITAS_DEFAULT_AUTO_MERGE_PR', saved.autoMerge);
  gate._setGithubOutageDepsForTests(null);
  await dispose();
});

beforeEach(async () => {
  world.merged = true;
  // The outage state stays in memory: never the operator's own data directory.
  delete process.env.RAPITAS_DATA_DIR;
  process.env.RAPITAS_DEFAULT_AUTO_MERGE_PR = 'false';
  _resetGithubOutageStateForTests();
  gate._setGithubOutageDepsForTests({
    fetchStatus: async () => ({
      components: [{ name: 'Git Operations', status: 'operational' }],
      incidents: [],
    }),
  });
  await db.task.updateMany({ data: { status: 'done', workflowStatus: 'completed' } });
});

/** Room for a loaded CI runner; the default 5s is shorter than the wait below. */
const TIMEOUT_MS = 30_000;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The resume runs in the background: wait for its effect, never start it from here. */
async function waitForStatus(taskId: number, workflowStatus: string): Promise<string | null> {
  for (let i = 0; i < 200; i++) {
    if ((await read(taskId)).workflowStatus === workflowStatus) break;
    await sleep(50);
  }
  return (await read(taskId)).workflowStatus;
}

async function expectCompletedWithoutBlock(taskId: number): Promise<void> {
  await recoverMergedTasks();
  const task = await read(taskId);
  expect([task.status, task.workflowStatus]).toEqual(['done', 'completed']);
  expect(await count(taskId, 'ci_repair_publish_failed')).toBe(0);
}

describe('実装担当の後処理から', () => {
  test(
    'マージ済みなら引き渡し、検証担当を起こさず完了に至る',
    async () => {
      const taskId = await seedRound();
      const advanceWorkflow = mock(async () => ({}) as never);

      await runPostProcessing({
        taskId,
        transition: { role: 'implementer', outputFile: null, nextStatus: 'in_progress' } as never,
        session: { id: 1 },
        language: 'ja',
        effectiveSuccess: true,
        phaseStatus: 'in_progress',
        isInvestigationPhase: false,
        advanceWorkflow,
        // Task 1583's handoff is a separate gate ahead of the publication.
        selfCheckHandoff: async () => 'proceed',
      });
      // The verifier would start from a 1s timer when the publication let the phase advance.
      await sleep(1300);

      expect(advanceWorkflow).not.toHaveBeenCalled();
      expect(await count(taskId, 'ci_repair_pr_merged')).toBe(1);
      expect((await read(taskId)).workflowStatus).toBe('verify_done');
      await expectCompletedWithoutBlock(taskId);
    },
    TIMEOUT_MS,
  );
});

describe('監視の障害の周回から', () => {
  test(
    '公開待ちの再開時にマージ済みなら、ブロックせず引き渡して完了に至る',
    async () => {
      const taskId = await seedRound();
      await recordPublishWait(db, taskId, {
        stage: 'ci_repair',
        workflowStatus: 'in_progress',
        source: 'ci_repair_publish',
      });

      await observeGithubOutageAndResume();

      expect(await waitForStatus(taskId, 'verify_done')).toBe('verify_done');
      expect((await read(taskId)).status).toBe('in-progress');
      expect(await isPublishWaitOpen(db, taskId)).toBe(false);
      expect(await count(taskId, 'ci_repair_pr_merged')).toBe(1);
      await expectCompletedWithoutBlock(taskId);
    },
    TIMEOUT_MS,
  );
});
