/**
 * cancelled-watcher.test
 *
 * Drives a cancelled blocking check from the AutoMergeWatcher down to the
 * exhaustion record: the real watcher, cancelled-checks, ci-failure and
 * exhaustion modules, with gh and persistence substituted. Reproduces task 1672
 * (one macOS leg cancelled while its sibling still ran → auto_merge_exhausted).
 */
import { describe, test, expect, mock, beforeEach } from 'bun:test';

interface FixtureCheck {
  name: string;
  bucket: string;
  link: string;
}

const MAC = 'Build (macos-latest)';
const LINT = 'Lint Code';
const link = (jobId: number) => `https://github.com/o/r/actions/runs/777/job/${jobId}`;

let checksFixture: FixtureCheck[] = [];
let rerunFailure: string | null = null;
let jobsFixture: Array<{ databaseId: number; steps: unknown[] }> = [];
let runAttempt = 1;
const execCalls: string[] = [];

type ExecCallback = (err: Error | null, result?: { stdout: string; stderr: string }) => void;
const execMock = mock((cmd: string, optsOrCb: unknown, cb?: ExecCallback) => {
  const callback = (typeof optsOrCb === 'function' ? optsOrCb : cb) as ExecCallback;
  execCalls.push(cmd);
  if (cmd.includes('run rerun') && rerunFailure !== null) {
    callback(Object.assign(new Error('Command failed'), { stderr: rerunFailure }));
    return;
  }
  const stdout = cmd.includes('--json jobs')
    ? JSON.stringify({ jobs: jobsFixture, attempt: runAttempt })
    : '[]';
  callback(null, { stdout, stderr: '' });
});
mock.module('node:child_process', () => ({ exec: execMock, execFile: execMock }));
mock.module('child_process', () => ({ exec: execMock, execFile: execMock }));

mock.module('../auto-merge-checks', () => ({
  readPrState: async () => 'open',
  blockingChecks: () => new Set([MAC, LINT]),
  evaluateAutoMergeChecks: () => 'fail',
  readPrChecks: async () => checksFixture,
  readMergeState: async () => 'BLOCKED',
  readHeadSha: async () => 'sha-current',
  updatePrBranch: async () => true,
  readIsDraft: async () => false,
  ghPath: () => 'gh',
}));

const transitions: Array<{ cause: string }> = [];
mock.module('../transition-recorder', () => ({
  recordTransition: mock(async (t: { cause: string }) => {
    transitions.push(t);
  }),
}));

const notifications: Array<{ type: string }> = [];
mock.module('../auto-merge-notify', () => ({
  notify: mock(async (n: { type: string }) => {
    notifications.push(n);
  }),
}));

// Task 1672's situation: the repair admission refuses, so the failure path parks.
const mockAttemptCiRepair = mock((..._args: unknown[]) => Promise.resolve({ bounced: false }));
mock.module('../ci-self-repair', () => ({
  attemptCiRepair: mockAttemptCiRepair,
  CI_REPAIR_CAUSE: 'ci_repair',
}));
const mockSelfVerifyMiss = mock(async () => {});
mock.module('../self-verify-miss', () => ({ recordSelfVerifyMiss: mockSelfVerifyMiss }));
mock.module('../auto-merge-task-guard', () => ({
  canContinueAutoMerge: async () => true,
  // merge-step imports it too; a mock without it stops the whole file at load.
  checkPreMergeDecision: async () => ({ ok: true, headSha: 'sha-current' }),
}));

let priorReruns = 0;
const prisma = {
  workflowTransition: {
    count: async () => 0,
    findFirst: async () => null,
    findMany: async ({ where }: { where: { cause: string } }) =>
      where.cause === 'auto_merge_cancelled_rerun'
        ? Array.from({ length: priorReruns }, () => ({
            metadata: JSON.stringify({ headSha: 'sha-current' }),
          }))
        : [],
  },
  gitHubPullRequest: { findFirst: async () => null, updateMany: async () => ({ count: 0 }) },
  task: { findUnique: async () => ({ themeId: 1 }), update: async () => ({}) },
};
mock.module('../../../config/database', () => ({
  prisma,
  ensureDatabaseConnection: async () => {},
}));
const noopLogger = { info: () => {}, error: () => {}, warn: () => {}, debug: () => {} };
mock.module('../../../config/logger', () => ({
  createLogger: () => noopLogger,
  logger: noopLogger,
}));
mock.module('../../github/conflict-task', () => ({
  fileConflictResolutionTask: async () => ({ created: false, taskId: null }),
}));
mock.module('../../github/pr-link', () => ({
  resolveIntegrationId: async () => 1,
  linkAutoCreatedPr: async () => null,
}));
mock.module('../../agents/orchestrator/git-operations/pr/branch-pr-ops', () => ({
  mergePullRequest: async () => ({ success: false, retriable: false }),
}));
mock.module('../../../utils/database/fail-closed-count', () => ({
  countWithFailClosed: (p: Promise<number>) => p,
}));

const { AutoMergeWatcher } = await import('../auto-merge-watcher');
const { processCandidate } = await import('../auto-merge/process-candidate');

const candidate = {
  taskId: 1672,
  taskTitle: 'test task',
  prNumber: 1828,
  baseBranch: 'develop',
  cwd: '/repo',
  threshold: 0,
  completedAt: new Date(),
  mode: 'merge' as const,
};

/** One watcher pass over the candidate. */
async function tick(): Promise<void> {
  const instance = AutoMergeWatcher.getInstance() as unknown as {
    process: (c: typeof candidate, blocking: Set<string>) => Promise<void>;
  };
  await instance.process(candidate, new Set([MAC, LINT]));
}

const reruns = () => execCalls.filter((c) => c.includes('run rerun')).length;
const exhausted = () => transitions.filter((t) => t.cause === 'auto_merge_exhausted').length;

beforeEach(() => {
  execCalls.length = 0;
  transitions.length = 0;
  notifications.length = 0;
  mockAttemptCiRepair.mockClear();
  mockSelfVerifyMiss.mockClear();
  checksFixture = [{ name: MAC, bucket: 'cancel', link: link(1) }];
  jobsFixture = [{ databaseId: 1, steps: [] }];
  rerunFailure = null;
  priorReruns = 0;
  runAttempt = 1;
});

describe('cancelled checks while the run is unfinished', () => {
  test('waits on a pending sibling job, then reruns once the run finished', async () => {
    checksFixture.push({ name: MAC, bucket: 'pending', link: link(2) });
    rerunFailure = 'run 777 cannot be rerun; This workflow is already running';
    await tick();
    expect(exhausted()).toBe(0);
    expect(reruns()).toBe(0);

    checksFixture = [{ name: MAC, bucket: 'cancel', link: link(1) }];
    rerunFailure = null;
    await tick();
    expect(reruns()).toBe(1);
    expect(exhausted()).toBe(0);
  });

  test('a rerun refused as already running is retried on the next tick', async () => {
    rerunFailure = 'run 777 cannot be rerun; This workflow is already running';
    await tick();
    await tick();
    expect(reruns()).toBe(2);
    expect(exhausted()).toBe(0);
    expect(mockAttemptCiRepair).not.toHaveBeenCalled();
  });
});

describe('cancelled jobs that never ran a step', () => {
  test('past the rerun budget they reach neither ci_repair nor exhaustion', async () => {
    priorReruns = 2;
    await tick();
    await tick();
    expect(mockAttemptCiRepair).not.toHaveBeenCalled();
    expect(mockSelfVerifyMiss).not.toHaveBeenCalled();
    expect(exhausted()).toBe(0);
    expect(notifications.every((n) => n.type === 'auto_merge_runner_unavailable')).toBe(true);
    expect(notifications.length).toBeGreaterThan(0);
  });

  test('mixed with a job that ran, only the latter goes to the failure path', async () => {
    priorReruns = 2;
    checksFixture = [
      { name: MAC, bucket: 'cancel', link: link(1) },
      { name: LINT, bucket: 'cancel', link: link(3) },
    ];
    jobsFixture = [
      { databaseId: 1, steps: [] },
      { databaseId: 3, steps: [{ name: 'Set up job' }] },
    ];
    await tick();
    expect(mockAttemptCiRepair.mock.calls[0]?.[1]).toEqual([LINT]);
    expect(mockSelfVerifyMiss).toHaveBeenCalledTimes(1);
  });
});

// Task 2348: through process-candidate's cancelled branch, a job that never got a
// runner is re-run on the run's first attempt only.
const step = () => processCandidate(candidate, new Set([MAC, LINT]));
describe('the run attempt bounds the re-run of step-less jobs', () => {
  test('runner が付かない取り消しは1回やり直す', async () => {
    expect(await step()).toBe('hold');
    expect(reruns()).toBe(1);
    expect(transitions.map((t) => t.cause)).toEqual(['auto_merge_cancelled_rerun']);
    expect(mockAttemptCiRepair).not.toHaveBeenCalled();
  });

  test('手順0の取り消しは2回目をやり直さず知らせる', async () => {
    runAttempt = 2;
    expect(await step()).toBe('hold');
    expect(reruns()).toBe(0);
    expect(transitions).toEqual([]);
    expect(notifications.map((n) => n.type)).toEqual(['auto_merge_runner_unavailable']);
    expect(mockAttemptCiRepair).not.toHaveBeenCalled();
  });
});
