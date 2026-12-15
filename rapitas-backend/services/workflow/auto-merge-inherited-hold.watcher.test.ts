/**
 * auto-merge-inherited-hold watcher テスト
 *
 * 本番の入口 `AutoMergeWatcher.tick` から、本線由来の保留 → 本線が緑 → ブランチ更新 →
 * 検査が緑 → マージ、の順に進み、CI の修正が一度も始まらないことを、実物の
 * handleCiFailure と SQLite で固定する（task 1863、境界の表3行目）。
 */
import { afterAll, expect, mock, test } from 'bun:test';
import * as actualChildProcess from 'node:child_process';
import { installSqliteJuryHarness } from './jury-review-run.sqlite.test-helpers';

const { db, dispose } = installSqliteJuryHarness();

// No test may reach a real gh or git.
const forbidden = () => {
  throw new Error('child_process must not be used by this test');
};
const childProcess = {
  ...actualChildProcess,
  exec: forbidden,
  execFile: forbidden,
  spawn: forbidden,
  execSync: forbidden,
  execFileSync: forbidden,
  spawnSync: forbidden,
};
mock.module('child_process', () => childProcess);
mock.module('node:child_process', () => childProcess);

const world = {
  bucket: 'fail' as 'fail' | 'pass',
  head: 'a'.repeat(40),
  baseFailing: new Set<string>(['test']),
  candidates: [] as Array<Record<string, unknown>>,
};
const updatePrBranch = mock(async () => {
  world.head = 'b'.repeat(40);
  return true;
});
mock.module('./auto-merge-checks', () => ({
  blockingChecks: () => new Set(['test']),
  evaluateAutoMergeChecks: () => world.bucket,
  readPrChecks: async () => [{ name: 'test', bucket: world.bucket }],
  readMergeState: async () => 'BLOCKED',
  readIsDraft: async () => false,
  readHeadSha: async () => world.head,
  readPrState: async () => 'open',
  updatePrBranch,
  ghPath: () => 'gh',
}));
mock.module('./ci-repair-round/no-diff-recovery/github', () => ({
  readBehindBy: async () => 2,
  readRunState: async () => null,
  rerunFailedJobs: async () => false,
}));
mock.module('./auto-merge-ci-attribution', () => ({
  readBaseFailingJobs: async () => world.baseFailing,
  splitInheritedFailures: (failed: string[], base: Set<string>) => ({
    inherited: failed.filter((n) => base.has(n)),
    own: failed.filter((n) => !base.has(n)),
  }),
}));
const attemptCiRepair = mock(async () => ({ bounced: true, attempt: 1 }));
mock.module('./ci-self-repair', () => ({ attemptCiRepair, CI_REPAIR_CAUSE: 'ci_repair' }));
mock.module('./auto-merge-premerge-gate', () => ({
  evaluatePreMergeGate: async () => ({ ok: true }),
  RATCHET_CHECK_NAME: 'ratchet-check',
}));
type Confirm = () => Promise<{ ok: boolean }>;
const mergePullRequest = mock(async (...args: unknown[]) => {
  await (args[5] as { confirm: Confirm }).confirm();
  return { success: true, mergeStrategy: 'squash' };
});
mock.module('../agents/orchestrator/git-operations/pr/branch-pr-ops', () => ({
  mergePullRequest,
}));
mock.module('./auto-run/open-pr-files-cache-decision', () => ({
  fetchPrDecisionState: async () => ({
    state: 'OPEN',
    files: [],
    headSha: world.head,
    reviews: [],
  }),
}));
mock.module('./code-scanning', () => ({
  collectCodeqlRepair: async () => ({ kind: 'none' }),
  CODEQL_CHECK_NAME: 'CodeQL',
}));
mock.module('./auto-merge-candidates', () => ({ findCandidates: async () => world.candidates }));
mock.module('./auto-merge-recovery', () => ({ recoverMergedTasks: async () => [] }));
mock.module('./auto-merge-baseline-drift', () => ({ checkBaselineDrift: async () => false }));
mock.module('./stale-pr-reaper', () => ({ reapStalePrs: async () => ({}) }));
mock.module('./pr-state-reconciler', () => ({ reconcilePrStates: async () => ({}) }));
mock.module('./github-outage/tick', () => ({ observeGithubOutageAndResume: async () => {} }));
mock.module('./auto-merge-notify', () => ({ notify: async () => {} }));
mock.module('./verifier-completion-check', () => ({
  verifierConfirmedForCompletion: async () => true,
}));
const completeTaskRow = mock(async () => true);
mock.module('./auto-merge-completion', () => ({ completeTaskRow }));
mock.module('../github/pr-link', () => ({
  resolveIntegrationId: async () => 1,
  linkAutoCreatedPr: async () => null,
}));

const { AutoMergeWatcher } = await import('./auto-merge-watcher');
const tick = () => AutoMergeWatcher.getInstance().tick();

afterAll(dispose);

test('やり直しが緑ならマージし修正回数は増えない', async () => {
  const task = await db.task.create({
    data: { title: 't', status: 'in-progress', workflowStatus: 'verify_done' },
  });
  world.candidates = [
    {
      taskId: task.id,
      taskTitle: 't',
      prNumber: 2030,
      baseBranch: 'develop',
      cwd: '/repo',
      threshold: 5,
      completedAt: new Date(),
      mode: 'merge',
      integrationId: 1,
      repository: 'owner/repo',
    },
  ];

  await tick(); // 本線が赤: 保留
  world.baseFailing = new Set();
  await tick(); // 本線が緑、古い失敗: ブランチ更新
  world.bucket = 'pass';
  await tick(); // やり直した検査が緑: マージ

  expect(updatePrBranch).toHaveBeenCalledTimes(1);
  expect(attemptCiRepair).not.toHaveBeenCalled();
  expect(mergePullRequest).toHaveBeenCalledTimes(1);
  expect(await db.workflowTransition.count({ where: { cause: 'ci_repair' } })).toBe(0);
});
