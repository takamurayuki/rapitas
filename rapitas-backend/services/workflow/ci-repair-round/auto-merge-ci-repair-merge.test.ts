/**
 * Acceptance 2 end to end (task 1599, verify round 1 finding R4) — after a
 * CI-repair fix was pushed and the verifier passed, the real merge hold parks
 * the task, and one real AutoMergeWatcher tick (findCandidates →
 * canContinueAutoMerge → process → mergePullRequest → completeTaskRow) merges
 * the PR on green CI and completes the task, against an in-memory DB. Only the
 * parts that reach GitHub or git are faked. The pre-fix flow, pending CI and a
 * verify save that has not reached the hold yet never merge.
 *
 * Run this file on its own: bun's mock.module is process-global.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';

interface Row {
  taskId: number;
  cause: string;
  toStatus: string;
  createdAt: Date;
}
type TaskRow = Record<string, unknown> & { status: string; workflowStatus: string };

const TASK = 1599;
const PR = 77;
let task: TaskRow;
let rows: Row[] = [];
let completions: Array<{ taskId: number; mode: string }> = [];
let ciState: 'pass' | 'pending' = 'pass';
let clock = 0;
const at = () => new Date(1_700_000_000_000 + ++clock * 1000);
const add = (cause: string, toStatus = 'in_progress') =>
  rows.push({ taskId: TASK, cause, toStatus, createdAt: at() });

type Where = { taskId?: number; cause?: string | { in: string[] }; createdAt?: { gte: Date } };
function matching(where: Where): Row[] {
  return rows
    .filter((r) => where.taskId == null || r.taskId === where.taskId)
    .filter((r) =>
      where.cause == null
        ? true
        : typeof where.cause === 'string'
          ? r.cause === where.cause
          : where.cause.in.includes(r.cause),
    )
    .filter((r) => !where.createdAt || r.createdAt >= where.createdAt.gte)
    .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
}

/** Prisma-like match on the task row for status / workflowStatus (string or `{ in }`). */
function taskMatches(where: Record<string, unknown>): boolean {
  const ok = (field: 'status' | 'workflowStatus') => {
    const w = where[field];
    if (w == null) return true;
    if (typeof w === 'string') return task[field] === w;
    return (w as { in: string[] }).in.includes(task[field]);
  };
  return (where.id == null || where.id === TASK) && ok('status') && ok('workflowStatus');
}

const db = {
  gitHubPullRequest: {
    findMany: async () => [
      {
        prNumber: PR,
        baseBranch: 'develop',
        linkedTaskId: TASK,
        integrationId: 1,
        integration: { ownerName: 'owner', repositoryName: 'repo' },
      },
    ],
    findFirst: async () => ({ title: 'pr', headBranch: 'bugfix/t1599', baseBranch: 'develop' }),
    updateMany: async () => ({ count: 1 }),
  },
  task: {
    findMany: async () => [],
    findUnique: async () => ({ ...task }),
    findFirst: async () => ({ workspaceId: null }),
    updateMany: async (a: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
      if (!taskMatches(a.where)) return { count: 0 };
      Object.assign(task, a.data);
      return { count: 1 };
    },
  },
  taskDeliverableCompletion: {
    findFirst: async () => null,
    create: async (a: { data: { taskId: number; mode: string } }) => {
      completions.push({ taskId: a.data.taskId, mode: a.data.mode });
      return {};
    },
    updateMany: async () => ({ count: 0 }),
    deleteMany: async () => ({ count: 0 }),
  },
  workflowQueueItem: { updateMany: async () => ({ count: 0 }) },
  workflowTransition: {
    count: async (a: { where: Where }) => matching(a.where).length,
    findFirst: async (a: { where: Where }) => matching(a.where)[0] ?? null,
    findMany: async (a: { where: Where }) => matching(a.where),
    create: async (a: { data: { taskId: number; cause: string; toStatus: string } }) => {
      rows.push({ ...a.data, createdAt: at() });
      return {};
    },
  },
  agentExecutionConfig: { findUnique: async () => null },
  userSettings: { findFirst: async () => null },
  themeAutoRun: { findFirst: async () => null },
  agentExecution: { findFirst: async () => ({ id: 1, status: 'completed', startedAt: null }) },
  notification: { findFirst: async () => null, create: async () => ({}) },
  $transaction: async <T>(fn: (tx: unknown) => Promise<T>) => fn(db),
};

mock.module('../../../config/database', () => ({
  prisma: db,
  ensureDatabaseConnection: async () => {},
}));
mock.module('../../../config/logger', () => ({
  createLogger: () => ({ info() {}, warn() {}, error() {}, debug() {} }),
}));

// Everything below reaches GitHub, git or the gh CLI — faked with ALL exports mirrored.
const mergePullRequest = mock(async () => ({ success: true, mergeStrategy: 'squash' }));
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
  evaluateAutoMergeChecks: () => ciState,
  readPrChecks: async () => [{ name: 'CI', state: ciState === 'pass' ? 'SUCCESS' : 'PENDING' }],
  readMergeState: async () => 'CLEAN',
  readPrState: async () => 'OPEN',
  updatePrBranch: async () => ({ success: true }),
  readHeadSha: async () => 'a'.repeat(40),
  readIsDraft: async () => false,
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
// Task 1537: a candidate needs a checkout of the PR's repository; this reads the git remote.
// The snapshot is its own gh call; these fakes answer gh by command, so it is answered 'unknown' here.
mock.module('../auto-merge/pr-snapshot', () => ({
  readPrSnapshot: async () => null,
  snapshotFromJson: () => null,
}));
const candidateLink = await import('../auto-merge-candidate-link');
mock.module('../auto-merge-candidate-link', () => ({
  ...candidateLink,
  defaultCandidateDeps: { checkoutRepository: async () => 'owner/repo' },
}));
// NOTE: Reads the protected verification verdict; its refusal side is covered with the real
// function by auto-merge-{watcher,recovery}.verifier-eligibility tests (plan 申し送り #2).
mock.module('../verifier-completion-check', () => ({
  verifierConfirmedForCompletion: async () => true,
}));
mock.module('../auto-merge-pending-timeout', () => ({
  PENDING_TIMEOUT_MS: 1,
  handlePendingTimeout: async () => 'waiting',
}));
mock.module('../auto-merge-exhaustion', () => ({
  EXHAUSTED_CAUSE: 'auto_merge_exhausted',
  resetExhaustedRecheckCooldowns: () => {},
  markExhausted: async () => {},
  readExhaustionRecord: async () => null,
  decideTerminalState: async () => ({ skip: false }),
}));

const { AutoMergeWatcher } = await import('../auto-merge-watcher');
const { holdForRequiredMerge } = await import('../required-merge-hold');
const tick = () => AutoMergeWatcher.getInstance().tick();

beforeEach(() => {
  rows = [];
  completions = [];
  clock = 0;
  ciState = 'pass';
  mergePullRequest.mockClear();
  task = {
    id: TASK,
    title: 'ci repair round',
    status: 'in-progress',
    workflowStatus: 'in_progress',
    completedAt: null,
    workingDirectory: process.cwd(),
    theme: null,
    themeId: null,
    autoCommit: true,
    autoCreatePR: true,
    autoMergePR: true,
    autoRunExcluded: false,
  };
  // The first round reached the hold, then CI failed and ci-self-repair sent it back.
  add('verify_awaiting_required_merge', 'verify_done');
  add('ci_repair', 'plan_approved');
});

/** The pushed fix passed verification and the verify gate held it (verify-gate.ts:268-298). */
async function verifiedAndHeld() {
  add('ci_repair_fix_pushed');
  add('file_saved:verify', 'verify_done');
  expect(
    await holdForRequiredMerge({ taskId: TASK, fromStatus: 'in_progress', source: 'test' }),
  ).toBe(true);
  expect(matching({ taskId: TASK })[0].cause).toBe('verify_awaiting_required_merge');
  expect(task).toMatchObject({ status: 'in-progress', workflowStatus: 'verify_done' });
}

describe('CI-repair round: one watcher tick merges and completes', () => {
  test('held after the pushed fix, CI green → merged and completed', async () => {
    await verifiedAndHeld();
    await tick();
    expect(mergePullRequest).toHaveBeenCalledTimes(1);
    expect((mergePullRequest.mock.calls[0] as unknown[])[1]).toBe(PR);
    expect(task).toMatchObject({ status: 'done', workflowStatus: 'completed' });
    expect(task.completedAt).toBeInstanceOf(Date);
    expect(completions).toEqual([{ taskId: TASK, mode: 'ci_merge' }]);
    expect(rows.some((r) => r.cause === 'auto_merged')).toBe(true);
  });

  test('pre-fix flow (bounced by verify_repair on the stale head) is never merged', async () => {
    add('verify_repair', 'in_progress');
    await tick();
    expect(mergePullRequest).not.toHaveBeenCalled();
    expect(task).toMatchObject({ status: 'in-progress', workflowStatus: 'in_progress' });
  });

  test('CI still pending on the pushed head → neither merged nor completed', async () => {
    await verifiedAndHeld();
    ciState = 'pending';
    await tick();
    expect(mergePullRequest).not.toHaveBeenCalled();
    expect(task).toMatchObject({ status: 'in-progress', workflowStatus: 'verify_done' });
  });

  test('verify saved but its post-processing has not reached the hold → not merged early', async () => {
    add('ci_repair_fix_pushed');
    add('file_saved:verify', 'verify_done');
    task.workflowStatus = 'verify_done';
    await tick();
    expect(mergePullRequest).not.toHaveBeenCalled();
    expect(task.status).toBe('in-progress');
  });
});
