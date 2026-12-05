/**
 * ci-repair-round / auto-merge-ci-repair-settle test support
 *
 * Module mocks that let the real AutoMergeWatcher tick settle a CI-repair round
 * against the fake DB. Only git / gh reads are faked. bun's mock.module is
 * process-global, so each importing test file must run with --isolate.
 */
import { mock } from 'bun:test';
import type { PrCheck } from '../auto-merge-checks';
import {
  A,
  add,
  db,
  h,
  PR,
  resetClock,
  TASK,
  V,
} from './auto-merge-ci-repair-settle.fake-db.test-support';

export * from './auto-merge-ci-repair-settle.fake-db.test-support';

mock.module('../../../config/database', () => ({
  prisma: db,
  ensureDatabaseConnection: async () => {},
}));
mock.module('../../../config/logger', () => ({
  createLogger: () => ({ info() {}, warn() {}, error() {}, debug() {} }),
}));

export const mergePullRequest = mock(async () => ({ success: true, mergeStrategy: 'squash' }));
mock.module('../../agents/orchestrator/git-operations/pr/branch-pr-ops', () => ({
  createBranch: async () => {},
  FOREIGN_PR_ERROR_PREFIX: 'foreign-pr:',
  createPullRequest: async () => ({ success: false }),
  mergePullRequest,
  revertChanges: async () => {},
}));
mock.module('../auto-merge-checks', () => ({
  blockingChecks: () => new Set(['CI']),
  ghPath: () => 'gh',
  evaluateAutoMergeChecks: () => 'pass',
  readPrChecks: async () => h.checks,
  readMergeState: async () => 'CLEAN',
  readPrState: async () => 'OPEN',
  updatePrBranch: async () => ({ success: true }),
  readHeadSha: async () => A,
  readIsDraft: async () => false,
}));
// The real collector reads the alerts through gh; a red aggregate row is repairable here.
mock.module('../code-scanning', () => ({
  CODEQL_CHECK_NAME: 'CodeQL',
  collectCodeqlRepair: async (_c: unknown, checks: PrCheck[]) =>
    checks.some((c) => c.name === 'CodeQL' && c.bucket === 'fail')
      ? { kind: 'repair', section: 'alerts' }
      : { kind: 'none' },
}));
mock.module('../auto-merge-premerge-gate', () => ({
  RATCHET_CHECK_NAME: 'file-size ratchet',
  runRatchetAtRef: async () => ({ ok: true }),
  evaluatePreMergeGate: async () => ({ ok: true }),
}));
mock.module('../auto-merge-baseline-drift', () => ({
  checkBaselineDrift: async () => {},
  resetBaselineDriftState: () => {},
}));
mock.module('../auto-merge-recovery', () => ({
  isConflictResolutionTaskFor: () => false,
  recoverMergedTasks: async () => [],
}));
mock.module('../stale-pr-reaper', () => ({ MAX_REAP_PER_TICK: 3, reapStalePrs: async () => ({}) }));
mock.module('../pr-state-reconciler', () => ({
  RECHECK_INTERVAL_MS: 1,
  MAX_CHECKS_PER_TICK: 1,
  reconcilePrStates: async () => ({}),
}));
mock.module('../../github/pr-link', () => ({
  resolveIntegrationId: async () => 1,
  ensureIntegrationId: async () => 1,
  linkAutoCreatedPr: async () => null,
}));
mock.module('../auto-merge-notify', () => ({ notify: async () => {} }));
const candidateLink = await import('../auto-merge-candidate-link');
mock.module('../auto-merge-candidate-link', () => ({
  ...candidateLink,
  defaultCandidateDeps: { checkoutRepository: async () => 'owner/repo' },
}));
mock.module('../verifier-completion-check', () => ({
  verifierConfirmedForCompletion: async () => true,
}));
mock.module('../auto-merge-pending-timeout', () => ({
  PENDING_TIMEOUT_MS: 1,
  handlePendingTimeout: async () => 'waiting',
}));

const { AutoMergeWatcher } = await import('../auto-merge-watcher');
export const settle = await import('./settle');
const { resetExhaustedRecheckCooldowns } = await import('../auto-merge-exhaustion');
export const tick = () => AutoMergeWatcher.getInstance().tick();

const probe = {
  resolveTarget: async () => ({
    prNumber: PR,
    branch: 'bugfix/t1747',
    cwd: process.cwd(),
    baseBranch: 'develop',
  }),
  readPrHead: async () => h.prHeads.shift() ?? A,
  readChecks: async () => h.checks,
  readGatesText: () =>
    JSON.stringify({ checks: h.required.map((name) => ({ name, mode: 'required' })) }),
  classify: async () => ({
    relation: h.relation,
    mergeCommits: h.relation === 'merge_only' ? [A] : [],
  }),
  readWorktree: async () => ({ ok: true as const }),
};

/** A verified, held task whose CI then failed, with the repair item still queued. */
export function resetHarness(): void {
  resetClock();
  Object.assign(h, {
    rows: [],
    logs: [],
    runningAgents: 0,
    beforeTx: null,
    relation: 'merge_only',
    prHeads: [],
    checks: [{ name: 'CI', bucket: 'pass' }],
    required: ['CI'],
  });
  mergePullRequest.mockClear();
  settle.__resetSettleCooldowns();
  settle.__setSettleProbeForTests(probe);
  resetExhaustedRecheckCooldowns();
  h.task = {
    id: TASK,
    title: 'settle a ci repair round',
    status: 'in-progress',
    workflowStatus: 'plan_approved',
    completedAt: null,
    workingDirectory: process.cwd(),
    theme: null,
    themeId: null,
    autoCommit: true,
    autoCreatePR: true,
    autoMergePR: true,
    autoRunExcluded: false,
    haltReason: null,
    workflowDisabled: false,
  };
  h.items = [
    {
      id: 9,
      taskId: TASK,
      status: 'queued',
      currentPhase: 'implement',
      priority: 60,
      result: JSON.stringify({
        ciRepairAdmission: { transitionId: 3, attempt: 1, state: 'active' },
      }),
    },
  ];
  // Verified and held, then CI failed on a flaky gate and ci-self-repair sent it back.
  add('verify_passed_awaiting_ci', 'verify_done', { publishedHead: V });
  add('verify_awaiting_required_merge', 'verify_done');
  add('ci_repair', 'plan_approved', { headSha: A });
}
