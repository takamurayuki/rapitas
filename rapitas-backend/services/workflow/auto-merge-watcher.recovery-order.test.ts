/**
 * auto-merge-watcher — tick 内の回収と候補処理の順序 (task 895)
 *
 * findCandidates は open PR しか走査しないため、マージ済みで完了書き込みが
 * 失われたタスクの回収は候補処理より先に行う必要がある。同一 tick で回収済みの
 * タスクが候補としても二重処理されないこと、回収が失敗しても候補処理が続行する
 * ことを検証する。
 */
import { describe, test, expect, mock, beforeEach } from 'bun:test';

// `logger` is mirrored for the same reason as ensureDatabaseConnection below.
const noopLogger = { info: () => {}, error: () => {}, warn: () => {}, debug: () => {} };
mock.module('../../config/logger', () => ({
  createLogger: () => noopLogger,
  logger: noopLogger,
}));

/** Ordered log of the tick's collaborators. / tick の呼び出し順ログ */
const order: string[] = [];

let recoveredIds: number[] = [];
let recoveryThrows = false;
mock.module('./auto-merge-recovery', () => ({
  recoverMergedTasks: () => {
    order.push('recover');
    if (recoveryThrows) return Promise.reject(new Error('recovery exploded'));
    return Promise.resolve(recoveredIds);
  },
}));

const candidate = (taskId: number) => ({
  taskId,
  taskTitle: 'task ' + taskId,
  prNumber: 600 + taskId,
  baseBranch: 'develop',
  cwd: '/repo',
  threshold: 5,
  completedAt: new Date(),
  mode: 'merge' as const,
  integrationId: 1,
  repository: 'owner/repo1' as never,
});

let candidates = [candidate(895), candidate(896)];
// #1410: null = .github/quality-gates.json unreadable; the tick must merge nothing.
let blockingFixture: Set<string> | null = new Set<string>();
mock.module('./auto-merge-candidates', () => ({
  findCandidates: () => {
    order.push('findCandidates');
    return Promise.resolve(candidates);
  },
}));

mock.module('./auto-merge-checks', () => ({
  // Mirrors the real module: auto-merge-pending-timeout imports readPrState.
  readPrState: async () => 'open',
  blockingChecks: () => blockingFixture,
  evaluateAutoMergeChecks: () => 'pending',
  readPrChecks: mock(() => Promise.resolve([])),
  readMergeState: mock(() => Promise.resolve('CLEAN')),
  readHeadSha: mock(() => Promise.resolve('sha')),
  updatePrBranch: mock(() => Promise.resolve(true)),
  readIsDraft: mock(() => Promise.resolve(false)),
  ghPath: () => 'gh',
}));
// task 1021: the watcher now consults the pre-merge gate + drift check; both would
// otherwise shell out to gh/git. Tests drive the gate result through mockGate.
const mockGate = mock(() =>
  Promise.resolve<{ ok: boolean; reason?: string; detail?: string }>({ ok: true }),
);
mock.module('./auto-merge-premerge-gate', () => ({
  evaluatePreMergeGate: mockGate,
  RATCHET_CHECK_NAME: 'ratchet-check',
}));
mock.module('./auto-merge-baseline-drift', () => ({
  checkBaselineDrift: mock(() => Promise.resolve(false)),
}));

mock.module('./auto-merge-ci-failure', () => ({ handleCiFailure: mock(() => Promise.resolve()) }));
mock.module('./ci-self-repair', () => ({
  attemptCiRepair: mock(() => Promise.resolve({ bounced: false })),
  CI_REPAIR_CAUSE: 'ci_repair',
}));
mock.module('../github/conflict-task', () => ({
  fileConflictResolutionTask: mock(() => Promise.resolve({ created: false, taskId: null })),
}));
mock.module('../github/pr-link', () => ({
  resolveIntegrationId: mock(() => Promise.resolve(1)),
  linkAutoCreatedPr: mock(() => Promise.resolve(null)),
}));
mock.module('./auto-merge-exhaustion', () => ({
  EXHAUSTED_CAUSE: 'auto_merge_exhausted',
  resetExhaustedRecheckCooldowns: () => {},
  markExhausted: mock(() => Promise.resolve()),
  decideTerminalState: () => Promise.resolve({ skip: false }),
  readExhaustionRecord: mock(() =>
    Promise.resolve({ exhausted: false, headSha: null, exhaustedAt: null }),
  ),
}));
mock.module('./auto-merge-notify', () => ({ notify: mock(() => Promise.resolve()) }));
mock.module('./transition-recorder', () => ({ recordTransition: mock(() => Promise.resolve()) }));
mock.module('../../utils/database/fail-closed-count', () => ({
  countWithFailClosed: mock((p: Promise<number>) => p),
}));
mock.module('../agents/orchestrator/git-operations/pr/branch-pr-ops', () => ({
  mergePullRequest: mock(() => Promise.resolve({ success: true, mergeStrategy: 'squash' })),
}));
mock.module('../../config/database', () => ({
  prisma: {
    workflowTransition: { count: mock(() => Promise.resolve(0)) },
    gitHubPullRequest: {
      findFirst: mock(() => Promise.resolve(null)),
      findMany: mock(() => Promise.resolve([])),
      updateMany: mock(() => Promise.resolve({ count: 0 })),
    },
    task: {
      findUnique: mock(() => Promise.resolve({ themeId: 1 })),
      update: mock(() => Promise.resolve({})),
      updateMany: mock(() => Promise.resolve({ count: 1 })),
    },
  },
  // config/index.ts re-exports this from './database'; omitting it makes that
  // re-export fail to resolve and the file errors out before any test runs. It
  // passed only because another test file in the same process mocked it more
  // completely — bun's mock.module registry is process-global.
  ensureDatabaseConnection: mock(async () => {}),
}));

const processed: number[] = [];
mock.module('./auto-merge-task-guard', () => ({
  canContinueAutoMerge: (taskId: number) => {
    processed.push(taskId);
    return Promise.resolve(false); // stop before process(); we only assert selection
  },
  checkPreMergeDecision: async () => ({ ok: false, reason: 'stopped' }),
}));

// Verifier eligibility is fixed as confirmed here; refusal is covered through the
// real gate in auto-merge-{watcher,recovery}.verifier-eligibility.test.ts.
mock.module('./verifier-completion-check', () => ({
  verifierConfirmedForCompletion: async () => true,
}));

const { AutoMergeWatcher } = await import('./auto-merge-watcher');

beforeEach(() => {
  order.length = 0;
  processed.length = 0;
  recoveredIds = [];
  recoveryThrows = false;
  candidates = [candidate(895), candidate(896)];
  blockingFixture = new Set<string>();
});

describe('AutoMergeWatcher.tick — マージ済み回収の順序', () => {
  test('recoverMergedTasks を findCandidates より先に実行する', async () => {
    await AutoMergeWatcher.getInstance().tick();

    expect(order).toEqual(['recover', 'findCandidates']);
  });

  test('同一 tick で回収済みのタスクは候補として二重処理しない', async () => {
    recoveredIds = [895];

    await AutoMergeWatcher.getInstance().tick();

    expect(processed).toEqual([896]);
  });

  test('回収が失敗しても候補処理は続行する', async () => {
    recoveryThrows = true;

    await AutoMergeWatcher.getInstance().tick();

    expect(order).toEqual(['recover', 'findCandidates']);
    expect(processed).toEqual([895, 896]);
  });
});

describe('AutoMergeWatcher.tick — gates definition unavailable (#1410)', () => {
  test('fails closed: no candidate is processed when blockingChecks() is null', async () => {
    blockingFixture = null;

    await AutoMergeWatcher.getInstance().tick();

    expect(order).toEqual(['recover', 'findCandidates']);
    expect(processed).toEqual([]);
  });
});
