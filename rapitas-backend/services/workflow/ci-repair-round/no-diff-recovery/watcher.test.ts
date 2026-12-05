/**
 * AutoMergeWatcher side of a no-diff recovery (task 1659) — after the real
 * merge hold the watcher may merge, an unanswered failure does not park the PR,
 * a repeated failure parks it without another re-run, and the watcher's own
 * re-run / update count the recovery's as spent.
 *
 * Run this file on its own: bun's mock.module is process-global.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';

const TASK = 1659;
const HEAD = 'sha-current';
const link = (job: number) => `https://github.com/o/r/actions/runs/900/job/${job}`;

interface Row {
  cause: string;
  toStatus: string;
  metadata: string;
  createdAt: Date;
}
let rows: Row[] = [];
let clock = 0;
let task = { status: 'in-progress', workflowStatus: 'in_progress', themeId: null };
let jobId = 1;
let headSha = HEAD;
let mergeState = 'BLOCKED';
let exhausted = 0;
let repairs = 0;
let updates = 0;
let gh: string[] = [];

function add(cause: string, metadata: Record<string, unknown> = {}, ageMs = 0) {
  rows.push({
    cause,
    toStatus: task.workflowStatus,
    metadata: JSON.stringify(metadata),
    createdAt: new Date(Date.now() - 60_000 - ageMs + ++clock),
  });
}

type Where = { cause?: string | { in: string[] }; NOT?: { cause: { in: string[] } } };
function matching({ cause, NOT }: Where): Row[] {
  return rows
    .filter((r) =>
      cause == null
        ? true
        : typeof cause === 'string'
          ? r.cause === cause
          : cause.in.includes(r.cause),
    )
    .filter((r) => !NOT || !NOT.cause.in.includes(r.cause))
    .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
}

const db = {
  task: {
    findUnique: async () => ({ ...task }),
    updateMany: async (a: { data: { status: string; workflowStatus: string } }) => {
      task = { ...task, status: a.data.status, workflowStatus: a.data.workflowStatus };
      return { count: 1 };
    },
  },
  workflowQueueItem: { updateMany: async () => ({ count: 0 }) },
  agentExecution: { findFirst: async () => null },
  themeAutoRun: { findFirst: async () => null },
  workflowTransition: {
    findMany: async (a: { where: Where }) => matching(a.where),
    findFirst: async (a: { where: Where }) => matching(a.where)[0] ?? null,
    create: async (a: { data: { cause: string; metadata: string; toStatus: string } }) => {
      add(a.data.cause, JSON.parse(a.data.metadata));
      return {};
    },
  },
  $transaction: async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> => fn(db),
};

const logger = { info() {}, debug() {}, warn() {}, error() {}, fatal() {} };
mock.module('../../../../config/logger', () => ({ createLogger: () => logger, logger }));
mock.module('../../../../config/database', () => ({
  prisma: db,
  ensureDatabaseConnection: async () => {},
}));
mock.module('../../../../config', () => ({ prisma: db, createLogger: () => logger }));
mock.module('../../auto-merge-checks', () => ({
  ghPath: () => 'gh',
  readPrState: async () => 'open',
  readHeadSha: async () => headSha,
  readMergeState: async () => mergeState,
  updatePrBranch: async () => {
    updates++;
    return true;
  },
  readPrChecks: async () => [{ name: 'Build', bucket: 'fail', link: link(jobId) }],
}));
mock.module('../../auto-merge-exhaustion', () => ({
  EXHAUSTED_CAUSE: 'auto_merge_exhausted',
  resetExhaustedRecheckCooldowns: () => {},
  markExhausted: async () => {
    exhausted++;
    add('auto_merge_exhausted');
  },
  decideTerminalState: async () => ({ skip: false }),
}));
mock.module('../../auto-merge-notify', () => ({ notify: async () => {} }));
mock.module('../../auto-merge-ci-attribution', () => ({
  readBaseFailingJobs: async () => new Set<string>(),
  splitInheritedFailures: (failed: string[]) => ({ inherited: [], own: failed }),
}));
mock.module('../../ci-self-repair', () => ({
  CI_REPAIR_CAUSE: 'ci_repair',
  attemptCiRepair: async () => {
    repairs++;
    return { bounced: true, attempt: 2 };
  },
}));
mock.module('../../self-verify-miss', () => ({ recordSelfVerifyMiss: async () => {} }));

const realChild = await import('node:child_process');
mock.module('node:child_process', () => ({
  ...realChild,
  exec: (cmd: string, _o: unknown, cb: (e: Error | null, r?: unknown) => void) => {
    gh.push(cmd);
    let stdout = '';
    if (cmd.includes('--json headSha')) stdout = JSON.stringify({ headSha });
    if (cmd.includes('--log-failed')) {
      stdout = [
        'Build\tInstall system dependencies\t00:00 apt-get install failed after 2 attempts.',
        'Build\tInstall system dependencies\t00:01 ##[error]Process completed with exit code 124.',
      ].join('\n');
    }
    cb(null, { stdout, stderr: '' });
  },
}));

const { handleCiFailure, UPDATE_BRANCH_ATTEMPTED_CAUSE } =
  await import('../../auto-merge-ci-failure');
const { ENV_FAILURE_RERUN_CAUSE } = await import('../../auto-merge-env-rerun');
const { canContinueAutoMerge } = await import('../../auto-merge-task-guard');
const { holdForRequiredMerge } = await import('../../required-merge-hold');
const records = await import('./records');

const candidate = {
  taskId: TASK,
  taskTitle: 't',
  prNumber: 7,
  baseBranch: 'develop',
  cwd: '/repo',
  threshold: 0,
  completedAt: new Date(),
  mode: 'merge' as const,
};
const fail = () => handleCiFailure(candidate, ['Build'], async () => false);

/** A round recovered by `cause` and held for the merge. */
async function recovered(cause: string, ageMs = 0) {
  add('ci_repair', { headSha: HEAD }, ageMs + 10);
  add(cause, { headSha: HEAD, jobIds: ['1'], attemptId: 'x' }, ageMs);
  await holdForRequiredMerge({
    taskId: TASK,
    fromStatus: 'in_progress',
    source: records.NO_DIFF_RECOVERY_SOURCE,
  });
}

beforeEach(() => {
  rows = [];
  clock = 0;
  task = { status: 'in-progress', workflowStatus: 'in_progress', themeId: null };
  jobId = 1;
  headSha = HEAD;
  mergeState = 'BLOCKED';
  exhausted = 0;
  repairs = 0;
  updates = 0;
  gh = [];
});

describe('watcher after a no-diff re-run', () => {
  test('the held task is mergeable again', async () => {
    await recovered('ci_no_diff_rerun');
    expect(task).toMatchObject({ status: 'in-progress', workflowStatus: 'verify_done' });
    expect(await canContinueAutoMerge(TASK)).toBe(true);
  });

  test('the old failure (same job id) is waited out, not parked', async () => {
    await recovered('ci_no_diff_rerun');
    await fail();
    expect(exhausted).toBe(0);
    expect(repairs).toBe(0);
    expect(gh.filter((c) => c.includes('run rerun'))).toEqual([]);
  });

  test('a new failure on the same head parks the PR without another re-run', async () => {
    await recovered('ci_no_diff_rerun');
    jobId = 2;
    await fail();
    expect(exhausted).toBe(1);
    expect(repairs).toBe(0);
    expect(gh.filter((c) => c.includes('run rerun'))).toEqual([]);
  });

  test('control: without a recovery the same failure is re-run by the environment path', async () => {
    add('ci_repair', { headSha: HEAD });
    await fail();
    expect(gh.filter((c) => c.includes('run rerun'))).toHaveLength(1);
  });

  test('after ten minutes the old failure is handled as usual', async () => {
    await recovered('ci_no_diff_rerun', records.RECOVERY_PENDING_MS);
    await fail();
    expect(exhausted).toBe(1);
  });

  test('the pending window includes its limit and ends one ms later', async () => {
    await recovered('ci_no_diff_rerun');
    const at = rows.find((r) => r.cause === 'ci_no_diff_rerun')!.createdAt.getTime();
    const pending = (now: number) => records.isRecoveryResultPending(candidate, ['Build'], now);
    expect(await pending(at + records.RECOVERY_PENDING_MS)).toBe(true);
    expect(await pending(at + records.RECOVERY_PENDING_MS + 1)).toBe(false);
  });

  test('no current failing check is not treated as pending', async () => {
    await recovered('ci_no_diff_rerun');
    expect(await records.isRecoveryResultPending(candidate, [])).toBe(false);
  });
});

describe('watcher after a no-diff branch update', () => {
  test('waits while the head is unchanged', async () => {
    await recovered('ci_no_diff_update_branch');
    await fail();
    expect(exhausted + repairs + updates).toBe(0);
  });

  test('a BEHIND head the recovery already updated is not updated again', async () => {
    await recovered('ci_no_diff_update_branch', records.RECOVERY_PENDING_MS);
    mergeState = 'BEHIND';
    await fail();
    expect(updates).toBe(0);

    headSha = 'sha-new';
    await fail();
    expect(updates).toBe(1);
  });

  test('a refused recovery is not pending', async () => {
    await recovered('ci_no_diff_update_branch');
    add('ci_no_diff_recovery_failed', { headSha: HEAD, attemptId: 'x' }, -1000);
    expect(await records.isRecoveryResultPending(candidate, ['Build'])).toBe(false);
  });
});

test('the spending causes match the constants of the watcher modules', () => {
  expect(records.RERUN_SPENDING_CAUSES).toContain(ENV_FAILURE_RERUN_CAUSE);
  expect(records.UPDATE_SPENDING_CAUSES).toContain(UPDATE_BRANCH_ATTEMPTED_CAUSE);
});
