/**
 * watcher-harness (test support)
 *
 * Mocks everything around the REAL AutoMergeWatcher tick, the REAL findCandidates and the REAL
 * decideTerminalState, so the github-outage tests drive the actual entry points (task 1731). The
 * status page and gh are fakes injected through the gate; nothing touches GitHub, githubstatus.com,
 * a database or ports 3000/3001. Call installWatcherHarness() at the top of a test file, then
 * import the watcher dynamically.
 */
import { mock } from 'bun:test';
import { resetCandidateMemo } from '../../auto-merge/candidate-memo';
import { tmpdir } from 'node:os';
import * as realCandidateLink from '../../auto-merge-candidate-link';
import type { PrProbe, RunInfo, StatusSummary } from '../classify';

type CheckState = 'pass' | 'fail' | 'pending' | 'unknown';

/** Mutable fixture every mock reads. */
export const fx = {
  tasks: [] as { taskId: number; prNumber: number }[],
  checks: new Map<number, CheckState>(),
  mergeState: 'CLEAN' as string | null,
  /** What canContinueAutoMerge answers (false = stop/guard refusal). */
  guardOk: true,
  /** Policy autoMergePR: true = merge mode, false = pr mode (complete on green, no merge). */
  autoMerge: true,
  recentBlocks: 0,
  totalBlocks: 0,
  notifications: [] as { type: string; title: string; message: string; metadata: string }[],
  /** When the task completed; past the CI timeout the watcher always re-evaluates. */
  completedAt: new Date('2026-12-02T00:00:00Z'),
  priorRows: [] as { taskId: number; cause: string; createdAt: Date }[],
  /** Task row and wait record the real task guard reads (task 1732). */
  guardTask: null as { status: string; workflowStatus: string; themeId: number | null } | null,
  waitRow: null as { cause: string; metadata: string } | null,
};

export const spies = {
  handleCiFailure: mock(async (..._a: unknown[]) => {}),
  handleCancelledChecks: mock(async (..._a: unknown[]) => null),
  handlePendingTimeout: mock(async (..._a: unknown[]) => 'waiting'),
  handleGreenPr: mock(
    async (..._a: unknown[]): Promise<'completed' | 'hold' | 'error'> => 'completed',
  ),
  handleMergeConflict: mock(async (..._a: unknown[]) => false),
  markConflictResolved: mock(async (..._a: unknown[]) => false),
  mark: mock(async (..._a: unknown[]) => {}),
  recordTransition: mock(async (..._a: unknown[]) => {}),
  notify: mock(async (..._a: unknown[]) => {}),
  readPrChecks: mock(async (..._a: unknown[]) => {}),
  evaluatePreMergeGate: mock(async (..._a: unknown[]) => {}),
  reconcilePrStates: mock(async (..._a: unknown[]) => ({})),
  readPrSnapshot: mock(
    async (..._a: unknown[]) => null as { state: string; fingerprint: string } | null,
  ),
};

/** Reset fixture and spies between tests. */
export function resetHarness(): void {
  // The watcher memo is module-global: a hold remembered by one test must not skip the next.
  resetCandidateMemo();
  fx.tasks = [];
  fx.checks = new Map();
  fx.mergeState = 'CLEAN';
  fx.guardOk = true;
  fx.autoMerge = true;
  fx.recentBlocks = 0;
  fx.totalBlocks = 0;
  fx.notifications = [];
  fx.priorRows = [];
  fx.completedAt = new Date('2026-12-02T00:00:00Z');
  fx.guardTask = null;
  fx.waitRow = null;
  for (const s of Object.values(spies)) s.mockClear();
}

const noopLogger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };

/** Install the module mocks. Must run before the watcher is imported. */
export function installWatcherHarness(options: { realTaskGuard?: boolean } = {}): void {
  const prisma = {
    gitHubPullRequest: {
      findMany: async () =>
        fx.tasks.map((t) => ({
          prNumber: t.prNumber,
          baseBranch: 'develop',
          linkedTaskId: t.taskId,
          // NOTE: findCandidates drops a row without its integration (task 1537).
          integrationId: 1,
          integration: { ownerName: 'o', repositoryName: 'r' },
        })),
    },
    task: { findMany: async () => [], findUnique: async () => fx.guardTask },
    agentExecution: { findFirst: async () => null },
    workflowTransition: {
      count: async ({ where }: { where: { cause?: string; createdAt?: unknown } }) =>
        where.cause === 'auto_merge_blocked'
          ? where.createdAt
            ? fx.recentBlocks
            : fx.totalBlocks
          : 0,
      findFirst: async ({ where }: { where?: { cause?: { in?: string[] } } } = {}) =>
        where?.cause?.in?.includes('publish_outage_wait') ? fx.waitRow : null,
      findMany: async () => fx.priorRows,
      create: async () => ({}),
    },
    agentExecutionConfig: { findUnique: async () => null },
    notification: {
      findFirst: async ({ where }: { where: { type: string; metadata?: { contains: string } } }) =>
        fx.notifications.find(
          (n) =>
            n.type === where.type &&
            (!where.metadata || n.metadata.includes(where.metadata.contains)),
        ) ?? null,
      create: async ({ data }: { data: (typeof fx.notifications)[number] }) => {
        fx.notifications.push(data);
        return data;
      },
    },
  };
  mock.module('../../../../config/database', () => ({
    prisma,
    ensureDatabaseConnection: async () => {},
  }));
  mock.module('../../../../config/logger', () => ({
    createLogger: () => noopLogger,
    logger: noopLogger,
  }));
  // NOTE: findCandidates requires the cwd to be a checkout of the PR's repository (task 1537).
  mock.module('../../auto-merge-candidate-link', () => ({
    ...realCandidateLink,
    defaultCandidateDeps: { checkoutRepository: async () => 'o/r' },
  }));
  mock.module('../../auto-merge-checks', () => ({
    blockingChecks: () => new Set(['Lint Code']),
    evaluateAutoMergeChecks: (checks: { pr: number }[]) =>
      fx.checks.get(checks[0]?.pr ?? 0) ?? 'pending',
    readPrChecks: async (_cwd: string, pr: number) => {
      spies.readPrChecks();
      return [{ name: 'Lint Code', bucket: 'pending', pr }];
    },
    readMergeState: async () => fx.mergeState,
    readPrState: async () => 'open',
    readHeadSha: async () => 'sha-head',
    updatePrBranch: async () => true,
    readIsDraft: async () => false,
    ghPath: () => 'gh',
  }));
  // The snapshot is its own gh call; these fakes answer gh by command, so it answers 'unknown'.
  mock.module('../../auto-merge/pr-snapshot', () => ({
    readPrSnapshot: (...a: unknown[]) => spies.readPrSnapshot(...a),
    snapshotFromJson: () => null,
  }));
  mock.module('../../auto-merge-ci-failure', () => ({ handleCiFailure: spies.handleCiFailure }));
  mock.module('../../auto-merge-cancelled-checks', () => ({
    splitRedChecks: () => ({ failed: [{ name: 'Lint Code' }], cancelled: [] }),
    handleCancelledChecks: spies.handleCancelledChecks,
    CANCELLED_RERUN_CAUSE: 'auto_merge_cancelled_rerun',
    MAX_CANCELLED_RERUNS: 2,
  }));
  if (!options.realTaskGuard) {
    mock.module('../../auto-merge-task-guard', () => ({
      canContinueAutoMerge: async () => fx.guardOk,
    }));
  }
  mock.module('../../auto-merge-recovery', () => ({
    recoverMergedTasks: async () => [],
    isConflictResolutionTaskFor: () => false,
  }));
  mock.module('../../auto-merge-premerge-gate', () => ({
    evaluatePreMergeGate: async () => {
      spies.evaluatePreMergeGate();
      return { ok: true };
    },
    RATCHET_CHECK_NAME: 'ratchet-check',
  }));
  mock.module('../../auto-merge-baseline-drift', () => ({ checkBaselineDrift: async () => false }));
  mock.module('../../stale-pr-reaper', () => ({
    reapStalePrs: async () => ({}),
    MAX_REAP_PER_TICK: 3,
  }));
  mock.module('../../pr-state-reconciler', () => ({
    reconcilePrStates: (...a: unknown[]) => spies.reconcilePrStates(...a),
    RECHECK_INTERVAL_MS: 1,
    MAX_CHECKS_PER_TICK: 5,
  }));
  mock.module('../../../agents/orchestrator/git-operations/pr/pr-draft-ops', () => ({
    readyPullRequest: async () => true,
  }));
  mock.module('../../auto-merge-draft-promotion', () => ({
    resolveDraftHold: async () => false,
    shouldPromoteDraftToReady: () => false,
  }));
  mock.module('../../auto-merge-pending-timeout', () => ({
    handlePendingTimeout: spies.handlePendingTimeout,
    PENDING_TIMEOUT_MS: 90 * 60_000,
  }));
  mock.module('../../auto-merge-steps', () => ({
    handleGreenPr: spies.handleGreenPr,
    handleMergeConflict: spies.handleMergeConflict,
    markConflictResolved: spies.markConflictResolved,
    mark: spies.mark,
  }));
  mock.module('../../auto-merge-steps/hold-status', () => ({
    readHoldStatus: async () => 'verify_done',
    UNKNOWN_HOLD_STATUS: 'unknown',
  }));
  mock.module('../../code-scanning', () => ({
    collectCodeqlRepair: async () => ({ kind: 'none' }),
    CODEQL_CHECK_NAME: 'CodeQL',
    CODEQL_SKIPPED_CAUSE: 'codeql_skipped',
    buildAlertSection: () => '',
    classifyAlerts: () => [],
    readCodeqlAlerts: async () => null,
    readPrFiles: async () => null,
  }));
  mock.module('../../automation-policy', () => ({
    resolveAutomationPolicy: async () => ({ autoMergePR: fx.autoMerge, autoCreatePR: true }),
    isStagedCompletionEnabled: () => true,
    resolveLandingMode: () => 'merge',
    LANDING_MODES: ['merge', 'pr', 'commit', 'none'],
  }));
  mock.module('../../../task/task-resolver', () => ({
    resolveTaskForAutoMerge: async (id: number) => ({
      id,
      title: `task ${id}`,
      status: 'done',
      workflowStatus: 'completed',
      completedAt: fx.completedAt,
      workingDirectory: tmpdir(),
      theme: null,
    }),
  }));
  mock.module('../../auto-merge-notify', () => ({ notify: spies.notify }));
  mock.module('../../../github/pr-link', () => ({
    resolveIntegrationId: async () => 1,
    linkAutoCreatedPr: async () => null,
  }));
  mock.module('../../../github/pr-lookup', () => ({
    findScopedOpenPr: async () => null,
    resolveIntegrationIdForTask: async () => 1,
  }));
  mock.module('../../required-merge-hold', () => ({
    AWAITING_REQUIRED_MERGE_CAUSE: 'verify_awaiting_required_merge',
    holdForRequiredMerge: async () => true,
  }));
  mock.module('../../transition-recorder', () => ({ recordTransition: spies.recordTransition }));
}

/** A status page summary with the given components overridden. */
export function statusWith(overrides: Record<string, string> = {}): StatusSummary {
  const names = [
    'Git Operations',
    'Webhooks',
    'API Requests',
    'Pull Requests',
    'Actions',
    'Copilot',
  ];
  return {
    components: names.map((name) => ({ name, status: overrides[name] ?? 'operational' })),
    incidents: [],
  };
}

/** A green run. */
export function run(id: number, over: Partial<RunInfo> = {}): RunInfo {
  return {
    databaseId: id,
    status: 'completed',
    conclusion: 'success',
    createdAt: '2026-12-03T00:00:00Z',
    attempt: 1,
    jobCount: 1,
    ...over,
  };
}

/** A PR probe whose required runs are green unless overridden. */
export function probeOf(over: Partial<PrProbe> = {}, repo = 'https://github.com/o/r'): PrProbe {
  return {
    headSha: 'sha1',
    headRef: 'feature/x',
    baseRef: 'develop',
    repo,
    mergeStateStatus: 'BLOCKED',
    skipCi: false,
    requiredFiles: ['test-lint.yml'],
    requiredRuns: { 'test-lint.yml': [run(1)] },
    anyRunCount: 1,
    ...over,
  };
}
