/**
 * blocked-write-paths.test
 *
 * Every post-execution path that sets Task.status to blocked writes exactly one
 * WorkflowTransition with a cause and a reason per call (task 1670).
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { createBlockingDb } from './blocked-write-paths.test-helpers';

const db = createBlockingDb();
const errors: Array<Record<string, unknown>> = [];

mock.module('../../../config/database', () => ({
  prisma: db.prisma,
  ensureDatabaseConnection: () => Promise.resolve(),
}));
mock.module('../../../config/logger', () => {
  const log = {
    info() {},
    warn() {},
    debug() {},
    fatal() {},
    error: (context: Record<string, unknown>) => void errors.push(context),
  };
  return { createLogger: () => log, logger: log, getBackendLogFilePath: () => '/tmp/b.log' };
});
mock.module('node:child_process', () => ({
  exec: (
    _cmd: string,
    _opts: unknown,
    cb: (err: Error | null, out: { stdout: string; stderr: string }) => void,
  ) => cb(null, { stdout: '', stderr: '' }),
  execFile: () => {},
  execSync: () => '',
  execFileSync: () => '',
  spawn: () => {},
  spawnSync: () => ({ status: 0 }),
}));

let diff = '';
mock.module('./post-handlers/post-execution-review-helpers', () => ({
  getDiff: () => Promise.resolve(diff),
  execAsync: () => Promise.resolve({ stdout: '', stderr: '' }),
  resolveBaseBranch: () => Promise.resolve('develop'),
  runAIReview: () => Promise.resolve(null),
  cleanupWorktree: () => Promise.resolve(),
  markTaskDone: () => Promise.resolve(),
}));
mock.module('../../../services/workflow/publication-cancellation-guard', () => ({
  publicationAborted: () => Promise.resolve(false),
  PUBLICATION_CANCELLED_ERROR: 'cancelled',
}));
mock.module('./shared/execution-output-validator', () => ({
  detectExecutionFailures: () => [{ pattern: 'vitest-eperm', excerpt: 'EPERM' }],
}));

const { handleExecuteResult } = await import('./post-handlers/execute-post-handler');
const { reviewAndCommitWorktree } = await import('./post-handlers/post-execution-review');
const { handleSuccessfulExecution } = await import('./post-handlers/success-execution-handler');
const { handleResearchResult } = await import('./research/research-phase-handler');

const WORKTREE = 'C:\\repo\\.worktrees\\task-1';
const base = {
  taskIdNum: 1,
  sessionId: 5,
  configId: 2,
  taskTitle: 't',
  workDir: 'C:\\repo',
  executionDir: WORKTREE,
};
const review = () =>
  reviewAndCommitWorktree({
    taskId: 1,
    taskTitle: 't',
    sessionId: 5,
    workDir: 'C:\\repo',
    executionDir: WORKTREE,
    sessionMode: null,
  });
const research = (output: string) =>
  handleResearchResult({
    result: { success: true, output },
    taskIdNum: 1,
    sessionId: 5,
    executionDir: WORKTREE,
  });

interface Path {
  name: string;
  cause: string;
  phase: string;
  source: string;
  reasonPart: string;
  arrange: () => void;
  run: () => Promise<void>;
}

const paths: Path[] = [
  {
    name: 'waiting for user input',
    cause: 'execution_waiting_for_input',
    phase: 'implement',
    source: 'execute-post-handler',
    reasonPart: '入力',
    arrange: () => {},
    run: () => handleExecuteResult({ ...base, result: { success: true, waitingForInput: true } }),
  },
  {
    name: 'no diff and no planning artifacts',
    cause: 'execution_empty_diff',
    phase: 'implement',
    source: 'post-execution-review',
    reasonPart: '変更',
    arrange: () => {
      diff = '';
    },
    run: review,
  },
  {
    name: 'changes without plan.md',
    cause: 'execution_missing_plan',
    phase: 'implement',
    source: 'post-execution-review',
    reasonPart: 'plan.md',
    arrange: () => {
      diff = 'diff --git a/x b/x';
    },
    run: review,
  },
  {
    name: 'changes while the plan is unapproved',
    cause: 'execution_plan_unapproved',
    phase: 'implement',
    source: 'post-execution-review',
    reasonPart: '承認',
    arrange: () => {
      db.reset('plan_created');
      db.state.planExists = true;
      diff = 'diff --git a/x b/x';
    },
    run: review,
  },
  {
    name: 'failure markers in the output',
    cause: 'execution_failure_markers',
    phase: 'implement',
    source: 'success-execution-handler',
    reasonPart: 'vitest-eperm',
    arrange: () => {},
    run: () => handleSuccessfulExecution({ ...base, result: { success: true, output: 'x' } }),
  },
  {
    name: 'research without a report',
    cause: 'research_no_output',
    phase: 'research',
    source: 'research-phase-handler',
    reasonPart: '調査',
    arrange: () => {},
    run: () => research('nothing useful'),
  },
  {
    name: 'rejected research report',
    cause: 'research_report_rejected',
    phase: 'research',
    source: 'research-report-harvester',
    reasonPart: 'too short',
    arrange: () => {},
    run: () => research('# 調査レポート\n短すぎる'),
  },
];

beforeEach(() => {
  db.reset();
  errors.length = 0;
  diff = '';
});

describe.each(paths)('$name', ({ cause, phase, source, reasonPart, arrange, run }) => {
  test('blocks and writes one row with the cause and the reason', async () => {
    arrange();
    await run();
    expect(db.state.task.status).toBe('blocked');
    const rows = db.holdRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ taskId: 1, cause, phase, actor: 'system' });
    expect(rows[0].metadata).toMatchObject({ source, sessionId: 5, taskStatusTo: 'blocked' });
    expect(rows[0].metadata.reason).toContain(reasonPart);
  });

  test('a second call writes a second row', async () => {
    arrange();
    await run();
    await run();
    expect(db.holdRows().map((r) => r.cause)).toEqual([cause, cause]);
  });

  test('an unwritable row leaves no hold, logs it and still settles the session', async () => {
    arrange();
    db.state.rowCreateFails = true;
    await run();
    expect(db.state.task.status).toBe('in-progress');
    expect(db.state.rows).toHaveLength(0);
    expect(errors).toContainEqual(expect.objectContaining({ taskId: 1, cause }));
    expect(db.state.sessionUpdates).toHaveLength(1);
  });
});

test('a saved planning phase with no diff is not blocked and writes no row', async () => {
  db.reset('plan_created');
  await review();
  expect(db.state.task.status).toBe('in-progress');
  expect(db.state.rows).toHaveLength(0);
});
