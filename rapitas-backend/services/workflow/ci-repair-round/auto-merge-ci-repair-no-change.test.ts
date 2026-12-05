/**
 * Task 1660 — a CI-repair round that did not change the PR head (a flaky
 * re-run, as in task 1569) leaves the earlier verification and merge hold
 * valid, so canContinueAutoMerge lets the watcher merge. Any sign that the
 * code or the verification changed — a new head, an unreadable head, a failed
 * publication, a pending re-verification, uncommitted or unpushed work in the
 * session worktree — still withholds the merge. Real git runs on temporary
 * repositories; only gh (readHeadSha) and the DB are faked.
 *
 * Run this file on its own: bun's mock.module is process-global.
 */
import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { existsSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import {
  cleanupRepos,
  cloneRepo,
  commitAhead,
  dirty,
  makeRepo,
  switchBranch,
  type TempRepo,
} from './head-unchanged.fixture';

interface Row {
  taskId: number;
  cause: string;
  createdAt: Date;
  metadata: string | null;
}

const TASK = 1569;
const PR = 1813;
const BRANCH = 'bugfix/t1569-flaky';
let rows: Row[] = [];
let clock = 0;
let prHead: string | null = null;
let worktreePath = '';
let workflowStatus = 'verify_done';
let workingDirectory: string | null = null;
let onReadHead: (() => void) | null = null;
const at = () => new Date(1_700_000_000_000 + ++clock * 1000);
const add = (cause: string, metadata: Record<string, unknown> | null = null) =>
  rows.push({
    taskId: TASK + nextTask,
    cause,
    createdAt: at(),
    metadata: metadata ? JSON.stringify(metadata) : null,
  });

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
      { prNumber: PR, headBranch: BRANCH, baseBranch: 'develop', state: 'open' },
    ],
  },
  task: {
    findUnique: async () => ({
      status: 'in-progress',
      themeId: null,
      workflowStatus,
      workingDirectory,
      githubPrId: PR,
      theme: null,
      developerModeConfig: { agentSessions: [{ worktreePath, branchName: BRANCH }] },
    }),
  },
  themeAutoRun: { findFirst: async () => null },
  agentExecution: { findFirst: async () => ({ id: 1, status: 'completed', startedAt: null }) },
  workflowTransition: {
    findFirst: async (a: { where: Where }) => matching(a.where)[0] ?? null,
    // Honors `take` like Prisma, so a capped read would really drop the oldest rows.
    findMany: async (a: { where: Where; take?: number }) =>
      matching(a.where).slice(0, a.take ?? Infinity),
  },
};

mock.module('../../../config/database', () => ({
  prisma: db,
  ensureDatabaseConnection: async () => {},
}));
const reasons: string[] = [];
const record = (fields: { reason?: string }) => {
  if (fields?.reason) reasons.push(fields.reason);
};
mock.module('../../../config/logger', () => ({
  createLogger: () => ({ info: record, warn: record, error() {}, debug() {} }),
}));
// NOTE: Mirror ALL exports of auto-merge-checks (process-global mock.module); only
// readHeadSha matters — it is the gh call that reports the PR head.
mock.module('../auto-merge-checks', () => ({
  blockingChecks: () => null,
  ghPath: () => 'gh',
  evaluateAutoMergeChecks: () => 'pass',
  readPrChecks: async () => [],
  readMergeState: async () => 'CLEAN',
  readPrState: async () => 'OPEN',
  updatePrBranch: async () => true,
  readHeadSha: async () => {
    onReadHead?.();
    return prHead;
  },
  readIsDraft: async () => false,
}));

const { canContinueAutoMerge } = await import('../auto-merge-task-guard');

let repo: TempRepo;
let nextTask = 0;

/** Withheld, and for the expected reason (the logged one; each test uses a fresh task id). */
async function expectWithheld(reason: string): Promise<void> {
  expect(await canContinueAutoMerge(TASK + nextTask)).toBe(false);
  expect(reasons.at(-1)).toBe(`ci_repair_unsettled:${reason}`);
}

/** Task 1569's record: hold, a no-diff CI repair, then state-only rows. */
function seed1569(sha: string | null = repo.sha): void {
  add('verify_awaiting_required_merge');
  add('ci_repair', sha ? { attempt: 1, headSha: sha } : { attempt: 1 });
  add('file_saved:question');
  add('question_resolved');
  add('orphan_requeue_exhausted');
  add('manual_status_change');
}

beforeEach(() => {
  nextTask += 1000; // fresh guard log key per test
  reasons.length = 0;
  rows = [];
  clock = 0;
  workflowStatus = 'verify_done';
  workingDirectory = null;
  onReadHead = null;
  repo = makeRepo(BRANCH);
  worktreePath = repo.dir;
  prHead = repo.sha;
});

afterAll(() => cleanupRepos());

describe('CI repair that left the PR head unchanged', () => {
  test('task 1569 sequence (hold → ci_repair, same head) may merge', async () => {
    seed1569();
    expect(await canContinueAutoMerge(TASK + nextTask)).toBe(true);
  });

  test('hold → ci_repair → ci_repair_no_diff with the same head may merge', async () => {
    add('verify_awaiting_required_merge');
    add('ci_repair', { headSha: repo.sha });
    add('ci_repair_no_diff');
    expect(await canContinueAutoMerge(TASK + nextTask)).toBe(true);
  });

  test('the PR head changed after the repair → withheld', async () => {
    seed1569();
    prHead = 'f'.repeat(40);
    await expectWithheld('head_changed');
  });

  test('the PR head cannot be read → withheld', async () => {
    seed1569();
    prHead = null;
    await expectWithheld('pr_head_unreadable');
  });

  test('ci_repair without headSha → withheld', async () => {
    seed1569(null);
    await expectWithheld('head_unknown');
  });

  test('two repairs on different heads → withheld', async () => {
    seed1569();
    add('ci_repair', { headSha: 'e'.repeat(40) });
    await expectWithheld('head_unknown');
  });

  test.each([
    ['ci_repair_publish_failed', 'publish_failed'],
    ['ci_repair_fix_pushed', 'fix_pushed'],
    ['file_saved:verify', 'verify_saved'],
    ['verify_repair', 'verify_repair'],
    ['file_saved:plan', 'replanned'],
    ['file_saved:research', 'replanned'],
  ])('%s after the hold → withheld', async (cause, reason) => {
    seed1569();
    add(cause);
    await expectWithheld(reason);
  });

  test('an invalidating row in the same millisecond as the hold → withheld', async () => {
    seed1569();
    const hold = rows.find((r) => r.cause === 'verify_awaiting_required_merge');
    rows.push({ ...hold!, cause: 'ci_repair_publish_failed' });
    await expectWithheld('publish_failed');
  });

  test('a publish failure buried under 250 newer state-only rows → withheld', async () => {
    seed1569();
    add('ci_repair_publish_failed');
    for (let i = 0; i < 250; i++) add('manual_status_change');
    await expectWithheld('publish_failed');
  });

  test('a fix pushed while gh was being read → withheld by the re-read', async () => {
    seed1569();
    onReadHead = () => {
      add('ci_repair_fix_pushed');
    };
    await expectWithheld('fix_pushed');
  });

  test('no merge hold at all → withheld', async () => {
    add('ci_repair', { headSha: repo.sha });
    await expectWithheld('no_hold');
  });

  test('the task is not verify_done (fix still queued) → withheld', async () => {
    seed1569();
    workflowStatus = 'plan_approved';
    await expectWithheld('not_verify_done');
  });
});

describe('default probe reads the session worktree', () => {
  test('an uncommitted file → withheld', async () => {
    seed1569();
    dirty(repo.dir);
    await expectWithheld('unpublished_changes');
  });

  test('a local commit not on the PR head → withheld', async () => {
    seed1569();
    commitAhead(repo.dir);
    await expectWithheld('unpublished_changes');
  });

  test('the worktree path no longer exists → withheld', async () => {
    seed1569();
    worktreePath = join(tmpdir(), 'head-unchanged-missing-worktree');
    expect(existsSync(worktreePath)).toBe(false);
    await expectWithheld('worktree_unreadable');
  });

  test('the worktree is on another branch → withheld', async () => {
    seed1569();
    switchBranch(repo.dir, 'other');
    await expectWithheld('worktree_off_branch');
  });

  test('a clean task.workingDirectory does not hide a dirty session worktree', async () => {
    seed1569();
    workingDirectory = cloneRepo(repo.dir); // same HEAD as the PR, nothing uncommitted
    dirty(repo.dir);
    await expectWithheld('unpublished_changes');
  });

  test('a dirty task.workingDirectory is ignored when the session worktree is clean', async () => {
    seed1569();
    workingDirectory = cloneRepo(repo.dir);
    dirty(workingDirectory);
    expect(await canContinueAutoMerge(TASK + nextTask)).toBe(true);
  });
});
