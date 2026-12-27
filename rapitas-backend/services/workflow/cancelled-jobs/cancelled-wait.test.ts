/**
 * cancelled-wait.test
 *
 * handleCancelledChecks' waiting, runner-unavailable notification and failure
 * logging: when a refused or exhausted rerun is not a code failure.
 */
import { describe, test, expect, mock, beforeEach } from 'bun:test';
import type { PrCheck } from '../auto-merge-checks';

let rerunFailure: string | null = null;
let jobsOutput: string | Error = '';
const execCalls: string[] = [];

type ExecCallback = (err: Error | null, result?: { stdout: string; stderr: string }) => void;
const execMock = mock((cmd: string, optsOrCb: unknown, cb?: ExecCallback) => {
  const callback = (typeof optsOrCb === 'function' ? optsOrCb : cb) as ExecCallback;
  execCalls.push(cmd);
  if (cmd.includes('run rerun')) {
    if (rerunFailure === null) callback(null, { stdout: '', stderr: '' });
    else callback(Object.assign(new Error('Command failed'), { stderr: rerunFailure }));
    return;
  }
  if (jobsOutput instanceof Error) callback(jobsOutput);
  else callback(null, { stdout: jobsOutput, stderr: '' });
});
mock.module('node:child_process', () => ({ exec: execMock, execFile: execMock }));
mock.module('child_process', () => ({ exec: execMock, execFile: execMock }));

mock.module('../auto-merge-checks', () => ({
  readPrState: async () => 'open',
  ghPath: () => 'gh',
  readHeadSha: async () => 'deadbeef',
}));

const recorded: Array<{ cause?: string }> = [];
mock.module('../transition-recorder', () => ({
  recordTransition: mock(async (t: { cause?: string }) => {
    recorded.push(t);
  }),
}));

const notifications: Array<{ type: string; title: string; message: string }> = [];
mock.module('../auto-merge-notify', () => ({
  notify: mock(async (n: { type: string; title: string; message: string }) => {
    notifications.push(n);
  }),
}));

let priorReruns = 0;
mock.module('../../../config/database', () => ({
  prisma: {
    workflowTransition: {
      findMany: async () =>
        Array.from({ length: priorReruns }, () => ({
          metadata: JSON.stringify({ headSha: 'deadbeef' }),
        })),
    },
  },
  ensureDatabaseConnection: async () => {},
}));

const warns: Array<Record<string, unknown>> = [];
const logger = {
  info: () => {},
  error: () => {},
  debug: () => {},
  warn: (fields: Record<string, unknown>) => {
    warns.push(fields);
  },
};
mock.module('../../../config/logger', () => ({ createLogger: () => logger, logger }));

const { handleCancelledChecks, MAX_CANCELLED_RERUNS } =
  await import('../auto-merge-cancelled-checks');

const candidate = {
  taskId: 1672,
  prNumber: 1828,
  cwd: '/repo',
  baseBranch: 'develop',
} as unknown as Parameters<typeof handleCancelledChecks>[0];

const check = (bucket: string, runId = 777, jobId = 1): PrCheck => ({
  name: 'Build (macos-latest)',
  bucket,
  link: `https://github.com/o/r/actions/runs/${runId}/job/${jobId}`,
});

const jobs = (...steps: unknown[]) =>
  JSON.stringify({ jobs: [{ databaseId: 1, steps }], attempt: 1 });

beforeEach(() => {
  execCalls.length = 0;
  recorded.length = 0;
  notifications.length = 0;
  warns.length = 0;
  priorReruns = 0;
  rerunFailure = null;
  jobsOutput = jobs();
});

describe('waiting for the run to finish', () => {
  test('a pending check of the same run waits without calling gh, even past the budget', async () => {
    priorReruns = MAX_CANCELLED_RERUNS;
    const rest = await handleCancelledChecks(candidate, [check('cancel')], [check('pending')]);
    expect(rest).toBeNull();
    expect(execCalls).toEqual([]);
    expect(recorded).toEqual([]);
    expect(notifications).toEqual([]);
  });

  test('a pending check of another run does not delay the rerun', async () => {
    const rest = await handleCancelledChecks(
      candidate,
      [check('cancel')],
      [check('pending', 888, 9)],
    );
    expect(rest).toBeNull();
    expect(execCalls.some((c) => c.includes('run rerun 777'))).toBe(true);
    expect(recorded).toHaveLength(1);
  });

  test('a rerun refused as in progress records and notifies nothing', async () => {
    rerunFailure = 'run 777 is still in progress';
    expect(await handleCancelledChecks(candidate, [check('cancel')])).toBeNull();
    expect(recorded).toEqual([]);
    expect(notifications).toEqual([]);
    expect(execCalls.filter((c) => c.includes('run rerun'))).toHaveLength(1);
  });

  test('the last rerun inside the budget is still dispatched', async () => {
    priorReruns = MAX_CANCELLED_RERUNS - 1;
    expect(await handleCancelledChecks(candidate, [check('cancel')])).toBeNull();
    expect(recorded).toHaveLength(1);
  });
});

describe('runner unavailable', () => {
  test('past the budget, names the missing runner instead of a CI failure', async () => {
    priorReruns = MAX_CANCELLED_RERUNS;
    // Two matrix legs share one name; the message lists it once.
    jobsOutput = JSON.stringify({
      jobs: [
        { databaseId: 1, steps: [] },
        { databaseId: 2, steps: [] },
      ],
      attempt: 1,
    });
    const rest = await handleCancelledChecks(candidate, [check('cancel'), check('cancel', 777, 2)]);
    expect(rest).toBeNull();
    expect(notifications).toHaveLength(1);
    expect(notifications[0]?.type).toBe('auto_merge_runner_unavailable');
    expect(notifications[0]?.title).toContain('実行環境');
    expect(notifications[0]?.title).not.toContain('CI失敗');
    expect(notifications[0]?.message).toContain('実行環境');
    expect(notifications[0]?.message.split('Build (macos-latest)')).toHaveLength(2);
    expect(recorded).toEqual([]);
  });

  test('a permanently refused rerun inside the budget is not counted as a failure', async () => {
    rerunFailure = 'run 777 cannot be rerun';
    expect(await handleCancelledChecks(candidate, [check('cancel')])).toBeNull();
    expect(notifications[0]?.type).toBe('auto_merge_runner_unavailable');
  });

  test('unreadable jobs wait for the next tick without notifying', async () => {
    priorReruns = MAX_CANCELLED_RERUNS;
    jobsOutput = new Error('gh: HTTP 502');
    expect(await handleCancelledChecks(candidate, [check('cancel')])).toBeNull();
    expect(notifications).toEqual([]);
    expect(warns.length).toBeGreaterThan(0);
  });

  test('a job that ran steps is handed to the failure path', async () => {
    priorReruns = MAX_CANCELLED_RERUNS;
    jobsOutput = jobs({ name: 'Set up job' });
    const rest = await handleCancelledChecks(candidate, [check('cancel')]);
    expect(rest).toEqual([check('cancel')]);
    expect(notifications).toEqual([]);
  });
});

describe('rerun failure logging', () => {
  test("logs gh's stderr with the task and run", async () => {
    rerunFailure = 'run 777 cannot be rerun; its workflow file may be broken';
    await handleCancelledChecks(candidate, [check('cancel')]);
    expect(warns[0]).toMatchObject({ stderr: rerunFailure, taskId: 1672, runId: '777' });
  });
});
