/**
 * auto-merge-watcher — post-merge local mirror sync scoping
 *
 * After a successful merge the watcher flips the LOCAL GitHubPullRequest row
 * to 'merged'. GitHubPullRequest holds every repo's PRs and prNumber collides
 * across repos, so the updateMany MUST be scoped by the candidate repo's
 * integrationId — an unscoped update also flipped another project's
 * same-numbered OPEN PR to merged, removing it from ITS auto-merge candidacy
 * (task #596). When the integration cannot be resolved the sync is skipped
 * (fail-closed) but completion/notification still proceed.
 */
import { describe, test, expect, mock, beforeEach } from 'bun:test';

// NOTE: readHeadSha/updatePrBranch are required by auto-merge-ci-failure — this
// mock replaces auto-merge-checks wholesale (bun mock.module is process-global),
// so omitting any export would crash importers.
mock.module('./auto-merge-checks', () => ({
  // Mirrors the real module: auto-merge-pending-timeout imports readPrState.
  readPrState: async () => 'open',
  blockingChecks: () => new Set(['Lint Code']),
  evaluateAutoMergeChecks: () => 'pass',
  readPrChecks: mock(() => Promise.resolve([{ name: 'Lint Code', bucket: 'pass' }])),
  readMergeState: mock(() => Promise.resolve('CLEAN')),
  readHeadSha: mock(() => Promise.resolve('sha-current')),
  updatePrBranch: mock(() => Promise.resolve(true)),
  // task 1099: not a draft, so this file's existing merge-flow tests are unaffected.
  readIsDraft: mock(() => Promise.resolve(false)),
  ghPath: () => 'gh',
}));

// task 1021: the watcher now consults the pre-merge gate + drift check; both would
// otherwise shell out to gh/git. Tests drive the gate result through mockGate.
const mockGate = mock(() =>
  Promise.resolve<{ ok: boolean; reason?: string; detail?: string }>({ ok: true }),
);
const mockHandleCiFailure = mock(() => Promise.resolve());
mock.module('./auto-merge-premerge-gate', () => ({
  evaluatePreMergeGate: mockGate,
  RATCHET_CHECK_NAME: 'ratchet-check',
}));
mock.module('./auto-merge-baseline-drift', () => ({
  checkBaselineDrift: mock(() => Promise.resolve(false)),
}));
mock.module('./auto-merge-ci-failure', () => ({ handleCiFailure: mockHandleCiFailure }));

mock.module('./ci-self-repair', () => ({
  attemptCiRepair: mock(() => Promise.resolve({ bounced: false })),
  CI_REPAIR_CAUSE: 'ci_repair',
}));

mock.module('../github/conflict-task', () => ({
  fileConflictResolutionTask: mock(() => Promise.resolve({ created: false, taskId: null })),
}));

const mockResolveIntegrationId = mock(() => Promise.resolve<number | null>(1));
mock.module('../github/pr-link', () => ({
  resolveIntegrationId: mockResolveIntegrationId,
  linkAutoCreatedPr: mock(() => Promise.resolve(null)),
}));

mock.module('./auto-merge-exhaustion', () => ({
  EXHAUSTED_CAUSE: 'auto_merge_exhausted',
  resetExhaustedRecheckCooldowns: () => {},
  markExhausted: mock(() => Promise.resolve()),
  decideTerminalState: () => Promise.resolve({ terminal: false }),
  readExhaustionRecord: mock(() =>
    Promise.resolve({ exhausted: false, headSha: null, exhaustedAt: null }),
  ),
}));

const mockNotify = mock(() => Promise.resolve());
mock.module('./auto-merge-notify', () => ({
  notify: mockNotify,
}));

mock.module('./transition-recorder', () => ({
  recordTransition: mock(() => Promise.resolve()),
}));

mock.module('../../utils/database/fail-closed-count', () => ({
  countWithFailClosed: mock((p: Promise<number>) => p),
}));

const mockUpdateMany = mock(() => Promise.resolve({ count: 1 }));
const mockTaskUpdate = mock(() => Promise.resolve({}));
const mockTaskComplete = mock(() => Promise.resolve({ count: 1 }));
const mockCanContinue = mock(() => Promise.resolve(true));
// Task 1537: the pre-merge decision check the watcher hands to the merge.
const mockPreMerge = mock(() =>
  Promise.resolve<{ ok: true; headSha: string } | { ok: false; reason: string }>({
    ok: true,
    headSha: 'h1',
  }),
);
mock.module('./auto-merge-task-guard', () => ({
  canContinueAutoMerge: mockCanContinue,
  checkPreMergeDecision: mockPreMerge,
}));
const mockPrisma = {
  workflowTransition: {
    count: mock(() => Promise.resolve(0)),
    findFirst: mock(() => Promise.resolve(null)),
    findMany: mock(() => Promise.resolve([])),
  },
  gitHubPullRequest: {
    findFirst: mock(() =>
      Promise.resolve({ title: 'PR title', headBranch: 'feature/x', baseBranch: 'develop' }),
    ),
    updateMany: mockUpdateMany,
  },
  task: {
    findUnique: mock(() => Promise.resolve({ themeId: 1 })),
    update: mockTaskUpdate,
    updateMany: mockTaskComplete,
  },
};
// NOTE: config/index.ts re-exports ensureDatabaseConnection from './database',
// so a mock carrying only `prisma` makes that re-export fail to resolve and the
// file errors out before any test runs. It passed only because another test
// file in the same process mocked it more completely — bun's mock.module
// registry is process-global — so running this file alone reported "0 pass".
mock.module('../../config/database', () => ({
  prisma: mockPrisma,
  ensureDatabaseConnection: mock(async () => {}),
}));

// NOTE (task 865): the real file moved to git-operations/pr/branch-pr-ops.ts;
// the old path here silently created a SEPARATE (never-consulted) module
// registry entry — auto-merge-watcher.ts's real import went unmocked and its
// mergePullRequest call reached the real implementation (2 fail).
type MergeTarget = {
  repository: string;
  confirm: () => Promise<{ ok: true; headSha: string } | { ok: false; reason: string }>;
};
// Like the real merge, it runs the confirmation it is given and sends nothing when refused.
const mockMerge = mock(
  async (
    _cwd: string,
    _pr: number,
    _t: number,
    _b: string,
    _guard?: () => Promise<boolean>,
    target?: MergeTarget,
  ): Promise<{ success: boolean; mergeStrategy?: 'squash'; held?: boolean; error?: string }> => {
    const v = target ? await target.confirm() : { ok: true as const, headSha: '' };
    if (!v.ok) return { success: false, held: true, error: v.reason };
    return { success: true, mergeStrategy: 'squash' };
  },
);
mock.module('../agents/orchestrator/git-operations/pr/branch-pr-ops', () => ({
  mergePullRequest: mockMerge,
}));

// `logger` is mirrored for the same reason as ensureDatabaseConnection above.
const noopLogger = { info: () => {}, error: () => {}, warn: () => {}, debug: () => {} };
mock.module('../../config/logger', () => ({
  createLogger: () => noopLogger,
  logger: noopLogger,
}));

// Verifier eligibility is fixed as confirmed here; refusal is covered through the
// real gate in auto-merge-{watcher,recovery}.verifier-eligibility.test.ts.
mock.module('./verifier-completion-check', () => ({
  verifierConfirmedForCompletion: async () => true,
}));

const { AutoMergeWatcher } = await import('./auto-merge-watcher');

type ProcessFn = (
  c: {
    taskId: number;
    taskTitle: string;
    prNumber: number;
    baseBranch: string;
    cwd: string;
    threshold: number;
    completedAt: Date | null;
    mode: 'merge' | 'pr';
    integrationId: number;
    repository: string;
  },
  blocking: Set<string>,
) => Promise<void>;

function getProcess(): ProcessFn {
  const instance = AutoMergeWatcher.getInstance() as unknown as { process: ProcessFn };
  return instance.process.bind(instance);
}

const candidate = {
  taskId: 491,
  taskTitle: 'test task',
  prNumber: 6,
  baseBranch: 'develop',
  cwd: '/repo/tripla',
  threshold: 0,
  completedAt: new Date(),
  mode: 'merge' as const,
  integrationId: 1,
  repository: 'takamurayuki/tripla',
};

beforeEach(() => {
  mockMerge.mockClear();
  mockHandleCiFailure.mockClear();
  mockGate.mockReset().mockResolvedValue({ ok: true });
  mockResolveIntegrationId.mockClear();
  mockResolveIntegrationId.mockImplementation(() => Promise.resolve<number | null>(1));
  mockUpdateMany.mockClear();
  mockTaskUpdate.mockClear();
  mockTaskComplete.mockClear();
  mockTaskComplete.mockResolvedValue({ count: 1 });
  mockCanContinue.mockReset().mockResolvedValue(true);
  mockPreMerge.mockReset().mockResolvedValue({ ok: true, headSha: 'h1' });
  mockNotify.mockClear();
});

describe('AutoMergeWatcher — post-merge local mirror sync', () => {
  test('does not complete or notify after a stop during merge', async () => {
    mockCanContinue.mockResolvedValue(false);
    await getProcess()(candidate, new Set(['Lint Code']));
    expect(mockTaskComplete).not.toHaveBeenCalled();
    expect(mockNotify).not.toHaveBeenCalled();
  });
  test('does not notify when cancellation wins the completion CAS', async () => {
    mockTaskComplete.mockResolvedValue({ count: 0 });
    await getProcess()(candidate, new Set(['Lint Code']));
    expect(mockNotify).not.toHaveBeenCalled();
    expect(mockTaskComplete.mock.calls[0][0]).toMatchObject({
      where: { status: { in: ['in-progress', 'in_progress', 'done', 'completed'] } },
    });
  });
  test("scopes the updateMany to the candidate repo's integrationId", async () => {
    await getProcess()(candidate, new Set(['Lint Code']));

    expect(mockUpdateMany).toHaveBeenCalledTimes(1);
    const arg = mockUpdateMany.mock.calls[0][0] as unknown as {
      where: { prNumber: number; state: string; integrationId?: number };
    };
    expect(arg.where.prNumber).toBe(6);
    expect(arg.where.state).toBe('open');
    // Without this scope another repo's open #6 would also be flipped to merged.
    expect(arg.where.integrationId).toBe(1);
  });

  test('task 1537: the mirror sync uses the selected integration, not one re-derived from cwd', async () => {
    mockResolveIntegrationId.mockImplementation(() => Promise.resolve<number | null>(1));
    await getProcess()({ ...candidate, integrationId: 7 }, new Set(['Lint Code']));
    const arg = mockUpdateMany.mock.calls[0][0] as unknown as { where: { integrationId: number } };
    expect(arg.where.integrationId).toBe(7);
    expect(mockResolveIntegrationId).not.toHaveBeenCalled();
  });

  test('a vanished mirror row is 0 updates: the confirmed merge still completes and notifies', async () => {
    mockUpdateMany.mockResolvedValueOnce({ count: 0 });
    await getProcess()(candidate, new Set(['Lint Code']));
    expect(mockTaskComplete).toHaveBeenCalledTimes(1);
    expect(mockNotify).toHaveBeenCalledTimes(1);
  });

  test('task 1537: the merge gets the selected repository and the pre-merge check for that PR', async () => {
    await getProcess()(candidate, new Set(['Lint Code']));
    const target = (mockMerge.mock.calls[0] as unknown[])[5] as MergeTarget;
    expect(target.repository).toBe('takamurayuki/tripla');
    expect(mockPreMerge).toHaveBeenCalledWith({
      taskId: 491,
      prNumber: 6,
      repository: 'takamurayuki/tripla',
      cwd: '/repo/tripla',
    });
  });

  test('task 1537: a PR waiting on a person is held — no completion, mark, notification or conflict task', async () => {
    mockPreMerge.mockResolvedValue({ ok: false, reason: 'awaiting_human_approval' });
    await getProcess()(candidate, new Set(['Lint Code']));
    expect(mockTaskComplete).not.toHaveBeenCalled();
    expect(mockNotify).not.toHaveBeenCalled();
    expect(mockUpdateMany).not.toHaveBeenCalled();
    expect(mockPrisma.gitHubPullRequest.findFirst).not.toHaveBeenCalled();
  });

  // task 1021: PR #707 merged with file-size never run — the gate is the last line of defence.
  test('does not merge when required workflows have not finished on the head SHA', async () => {
    mockGate.mockResolvedValue({ ok: false, reason: 'workflows_pending', detail: 'file-size.yml' });
    await getProcess()(candidate, new Set(['Lint Code']));
    expect(mockMerge).not.toHaveBeenCalled();
    expect(mockTaskComplete).not.toHaveBeenCalled();
    expect(mockNotify).not.toHaveBeenCalled();
  });

  test('does not merge on a gate error (fail closed)', async () => {
    mockGate.mockResolvedValue({ ok: false, reason: 'gate_error', detail: 'worktree failed' });
    await getProcess()(candidate, new Set(['Lint Code']));
    expect(mockMerge).not.toHaveBeenCalled();
  });

  test('routes a ratchet violation to CI repair instead of merging', async () => {
    mockGate.mockResolvedValue({
      ok: false,
      reason: 'ratchet_violation',
      detail: 'x.ts: 654 > 628',
    });
    await getProcess()(candidate, new Set(['Lint Code']));
    expect(mockMerge).not.toHaveBeenCalled();
    expect(mockHandleCiFailure).toHaveBeenCalledTimes(1);
    expect((mockHandleCiFailure.mock.calls[0] as unknown[])[1]).toEqual(['ratchet-check']);
  });

  test('merges when the gate passes, asking for the local ratchet only in merge mode', async () => {
    await getProcess()(candidate, new Set(['Lint Code']));
    expect(mockMerge).toHaveBeenCalledTimes(1);
    // task 1145: the blocking set rides along so the gate's required-workflow
    // check can ignore a run held open only by an advisory job.
    expect(mockGate.mock.calls[0]).toEqual([
      '/repo/tripla',
      6,
      { localRatchet: true, blocking: new Set(['Lint Code']) },
    ]);
  });
});
