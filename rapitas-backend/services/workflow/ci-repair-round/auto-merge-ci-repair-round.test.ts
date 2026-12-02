/**
 * Acceptance 2 (task 1599) — after a CI-repair fix is pushed and the verifier
 * passes, the real merge hold parks the task at verify_awaiting_required_merge
 * and the watcher's own functions (findCandidates + canContinueAutoMerge),
 * run against an in-memory DB, pick it up for merge. The pre-fix flow
 * (bounced by verify_repair) is never picked up, and a task whose verify
 * post-processing has not reached the hold yet is never merged early.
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
interface TaskRow {
  id: number;
  title: string;
  status: string;
  workflowStatus: string;
  completedAt: Date | null;
  workingDirectory: string | null;
  theme: null;
  themeId: number | null;
  autoCommit: boolean;
  autoCreatePR: boolean;
  autoMergePR: boolean;
  autoRunExcluded: boolean;
}

const TASK = 1599;
let task: TaskRow;
let rows: Row[] = [];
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

const db = {
  gitHubPullRequest: {
    findMany: async () => [
      {
        prNumber: 77,
        baseBranch: 'develop',
        linkedTaskId: TASK,
        integrationId: 1,
        integration: { ownerName: 'owner', repositoryName: 'repo' },
      },
    ],
  },
  task: {
    findMany: async () => [],
    findUnique: async () => ({ ...task }),
    updateMany: async (a: {
      where: { workflowStatus: string | null; status: { in: string[] } };
    }) => {
      const ok =
        task.workflowStatus === a.where.workflowStatus && a.where.status.in.includes(task.status);
      if (ok) Object.assign(task, { status: 'in-progress', workflowStatus: 'verify_done' });
      return { count: ok ? 1 : 0 };
    },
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
// NOTE: Mirror ALL exports of auto-merge-exhaustion (process-global mock.module);
// decideTerminalState shells out to gh, which this test must not do.
mock.module('../auto-merge-exhaustion', () => ({
  EXHAUSTED_CAUSE: 'auto_merge_exhausted',
  resetExhaustedRecheckCooldowns: () => {},
  markExhausted: async () => {},
  decideTerminalState: async () => ({ skip: false }),
}));

// Task 1537: a candidate needs a checkout of the PR's repository; this reads the git remote.
const candidateLink = await import('../auto-merge-candidate-link');
mock.module('../auto-merge-candidate-link', () => ({
  ...candidateLink,
  defaultCandidateDeps: { checkoutRepository: async () => 'owner/repo' },
}));

const { findCandidates } = await import('../auto-merge-candidates');
const { canContinueAutoMerge } = await import('../auto-merge-task-guard');
const { holdForRequiredMerge } = await import('../required-merge-hold');

beforeEach(() => {
  rows = [];
  clock = 0;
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

describe('CI-repair round → merge hold → watcher', () => {
  test('after the pushed fix passes verification, the task is held and merged on CI green', async () => {
    add('ci_repair_fix_pushed');
    add('file_saved:verify', 'verify_done');
    // The verify gate holds via the real holdForRequiredMerge (verify-gate.ts:268-298).
    expect(
      await holdForRequiredMerge({ taskId: TASK, fromStatus: 'in_progress', source: 'test' }),
    ).toBe(true);
    expect(task).toMatchObject({ status: 'in-progress', workflowStatus: 'verify_done' });
    expect(matching({ taskId: TASK })[0].cause).toBe('verify_awaiting_required_merge');

    const candidates = await findCandidates();
    expect(candidates).toEqual([expect.objectContaining({ taskId: TASK, mode: 'merge' })]);
    expect(await canContinueAutoMerge(TASK)).toBe(true);
  });

  test('pre-fix flow: the verifier bounced on the stale head, so the task is never picked up', async () => {
    add('verify_repair', 'in_progress');
    expect(await findCandidates()).toEqual([]);
  });

  test('verify saved but post-processing not done (no hold yet): never merged early', async () => {
    add('ci_repair_fix_pushed');
    add('file_saved:verify', 'verify_done');
    task.workflowStatus = 'verify_done';
    expect(await findCandidates()).toEqual([expect.objectContaining({ taskId: TASK })]);
    expect(await canContinueAutoMerge(TASK)).toBe(false);
  });

  test('a newer verify save after the hold (re-verification in flight) withholds the merge', async () => {
    add('ci_repair_fix_pushed');
    add('file_saved:verify', 'verify_done');
    await holdForRequiredMerge({ taskId: TASK, fromStatus: 'in_progress', source: 'test' });
    add('file_saved:verify', 'verify_done');
    expect(await canContinueAutoMerge(TASK)).toBe(false);
  });

  // Task 1660: hold → ci_repair at verify_done passes only when the session worktree
  // and PR head prove nothing changed; with no PR / worktree on record it fails closed.
  test('hold → ci_repair at verify_done without a resolvable PR worktree stays withheld', async () => {
    task.workflowStatus = 'verify_done';
    expect(await canContinueAutoMerge(TASK)).toBe(false);
  });

  test('a landed merge is still completed regardless of the round', async () => {
    task.workflowStatus = 'verify_done';
    expect(await canContinueAutoMerge(TASK, { mergeLanded: true })).toBe(true);
  });
});
