/**
 * hold-records.test
 *
 * Task 1650: every auto-merge hold / re-run / skip record carries the task's
 * workflowStatus at the time of writing, so an unfinished task is never logged
 * as completed. Records of a real completion stay `completed`.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';

interface Row {
  fromStatus: string;
  toStatus: string;
  cause: string;
}

let status: string | null = 'verify_done';
let statusUnreadable = false;
const rows: Row[] = [];
/** Runs inside every `gh run rerun`, i.e. between the gh call and the record. */
let duringRerun: () => void = () => {};

mock.module('../../../config/database', () => ({
  prisma: {
    task: {
      findUnique: async () => {
        if (statusUnreadable) throw new Error('db unavailable');
        return { workflowStatus: status };
      },
    },
    workflowTransition: {
      findMany: async () => [],
      findFirst: async () => null,
      count: async () => 0,
    },
    gitHubPullRequest: { updateMany: async () => ({ count: 1 }) },
  },
  ensureDatabaseConnection: async () => {},
}));
const logger = { info() {}, debug() {}, warn() {}, error() {}, fatal() {} };
mock.module('../../../config/logger', () => ({ createLogger: () => logger, logger }));
mock.module('../transition-recorder', () => ({
  recordTransition: async (row: Row) => {
    rows.push(row);
  },
}));
mock.module('../auto-merge-notify', () => ({ notify: async () => {} }));

const JOB_LINK = 'https://github.com/o/r/actions/runs/777/job/1';
const APT_TIMEOUT_LOG = [
  'build\tInstall system dependencies\t00:00 apt-get install failed after 3 attempts',
  'build\tInstall system dependencies\t00:01 Process completed with exit code 124',
].join('\n');

type ExecCallback = (err: Error | null, res?: { stdout: string; stderr: string }) => void;
const exec = (cmd: string, _opts: unknown, cb: ExecCallback) => {
  if (cmd.includes('run rerun')) duringRerun();
  let stdout = '';
  if (cmd.includes('--json headSha')) stdout = JSON.stringify({ headSha: 'sha1' });
  if (cmd.includes('--log-failed')) stdout = APT_TIMEOUT_LOG;
  if (cmd.includes('--json jobs')) {
    stdout = JSON.stringify({ jobs: [{ databaseId: 1, steps: [] }], attempt: 1 });
  }
  cb(null, { stdout, stderr: '' });
};
mock.module('node:child_process', () => ({ exec, execFile: exec }));
mock.module('child_process', () => ({ exec, execFile: exec }));

let mergeState = 'BLOCKED';
mock.module('../auto-merge-checks', () => ({
  ghPath: () => 'gh',
  readHeadSha: async () => 'sha1',
  readMergeState: async () => mergeState,
  readPrState: async () => 'open',
  updatePrBranch: async () => true,
  readPrChecks: async () => [{ name: 'Build', bucket: 'fail', link: JOB_LINK }],
}));
mock.module('../auto-merge-ci-attribution', () => ({
  readBaseFailingJobs: async () => new Set(['Test']),
  splitInheritedFailures: (failed: string[], base: Set<string>) => ({
    inherited: failed.filter((n) => base.has(n)),
    own: failed.filter((n) => !base.has(n)),
  }),
}));
mock.module('../ci-self-repair', () => ({
  attemptCiRepair: async () => ({ bounced: true, attempt: 1 }),
  CI_REPAIR_CAUSE: 'ci_repair',
}));

let mergeSucceeds = true;
mock.module('../../agents/orchestrator/git-operations/pr/branch-pr-ops', () => ({
  mergePullRequest: async () =>
    mergeSucceeds ? { success: true, mergeStrategy: 'squash' } : { success: false, error: 'draft' },
}));
mock.module('../../github/pr-link', () => ({ resolveIntegrationId: async () => 1 }));
mock.module('../auto-merge-task-guard', () => ({
  canContinueAutoMerge: async () => true,
  // merge-step imports it too; a mock without it stops the whole file at load.
  checkPreMergeDecision: async () => ({ ok: true, headSha: 'sha-current' }),
}));
mock.module('../verifier-completion-check', () => ({
  verifierConfirmedForCompletion: async () => true,
}));
mock.module('../auto-merge-completion', () => ({ completeTaskRow: async () => true }));

const { handleGreenPr, mark } = await import('./merge-step');
const { markExhausted } = await import('../auto-merge-exhaustion');
const { handleCiFailure } = await import('../auto-merge-ci-failure');
const { handleEnvFailureRerun } = await import('../auto-merge-env-rerun');
const { handleCancelledChecks } = await import('../auto-merge-cancelled-checks');
const { collectCodeqlRepair } = await import('../code-scanning/collect-codeql-repair');

const candidate = {
  taskId: 1580,
  prNumber: 1804,
  cwd: '/repo',
  baseBranch: 'develop',
  threshold: 0,
  mode: 'merge',
} as unknown as Parameters<typeof handleGreenPr>[0];

const noConflict = async () => false;

/** cause → the call that makes the watcher write it. */
const HOLD_WRITERS: Array<[string, () => Promise<unknown>]> = [
  [
    'auto_merge_blocked',
    () => {
      mergeSucceeds = false;
      return handleGreenPr(candidate, noConflict);
    },
  ],
  ['auto_merge_conflict_filed', () => mark(1580, 'auto_merge_conflict_filed', 'filed')],
  ['auto_merge_exhausted', () => markExhausted(1580, 1804, '/repo', 'budget')],
  [
    'auto_merge_update_branch_attempted',
    () => {
      mergeState = 'BEHIND';
      return handleCiFailure(candidate, ['Test'], noConflict);
    },
  ],
  // `Test` is absent from the checks list, so the env re-run declines first.
  ['auto_merge_ci_inherited_hold', () => handleCiFailure(candidate, ['Test'], noConflict)],
  ['auto_merge_env_failure_rerun', () => handleEnvFailureRerun(candidate, ['Build'])],
  [
    'auto_merge_cancelled_rerun',
    () => handleCancelledChecks(candidate, [{ name: 'Build', bucket: 'cancel', link: JOB_LINK }]),
  ],
  [
    'auto_merge_codeql_skipped',
    () =>
      collectCodeqlRepair(candidate, [{ name: 'CodeQL', bucket: 'fail' }], async (args) =>
        args[1].includes('code-scanning') ? '[]' : JSON.stringify({ head: { sha: 'sha1' } }),
      ),
  ],
];

beforeEach(() => {
  status = 'verify_done';
  statusUnreadable = false;
  rows.length = 0;
  mergeState = 'BLOCKED';
  mergeSucceeds = true;
  duringRerun = () => {};
});

const written = () => rows.map((r) => [r.cause, r.fromStatus, r.toStatus]);

describe.each(HOLD_WRITERS)('%s', (cause, write) => {
  test.each(['verify_done', 'in_progress'])('records the actual status %s', async (actual) => {
    status = actual;
    await write();
    expect(written()).toEqual([[cause, actual, actual]]);
  });

  test('a null status is written as unknown', async () => {
    status = null;
    await write();
    expect(written()).toEqual([[cause, 'unknown', 'unknown']]);
  });

  test('an unreadable status still writes the row', async () => {
    statusUnreadable = true;
    await write();
    expect(written()).toEqual([[cause, 'unknown', 'unknown']]);
  });
});

describe('records that follow a status change', () => {
  test.each(HOLD_WRITERS.filter(([cause]) => /env_failure|cancelled_rerun/.test(cause)))(
    '%s reads the status after the re-run was dispatched',
    async (cause, write) => {
      duringRerun = () => {
        status = 'in_progress';
      };
      await write();
      expect(written()).toEqual([[cause, 'in_progress', 'in_progress']]);
    },
  );
});

describe('records of a real completion', () => {
  const completions: Array<[string, 'merge' | 'pr']> = [
    ['auto_merged', 'merge'],
    ['pr_ci_completed', 'pr'],
  ];

  test.each(completions)('%s stays completed', async (cause, mode) => {
    await handleGreenPr({ ...candidate, mode }, noConflict);
    expect(written()).toEqual([[cause, 'completed', 'completed']]);
  });

  test.each(completions)('%s stays completed when the read fails', async (cause, mode) => {
    statusUnreadable = true;
    await handleGreenPr({ ...candidate, mode }, noConflict);
    expect(written()).toEqual([[cause, 'completed', 'completed']]);
  });
});
