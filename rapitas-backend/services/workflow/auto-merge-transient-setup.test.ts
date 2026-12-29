/**
 * auto-merge-transient-setup の入口テスト
 *
 * 準備の手順の一時的な失敗（HTTP 5xx・接続の失敗）と、手順0の取り消しが、
 * handleCiFailure / handleCancelledChecks の本番の入口で run ごとに1回だけ
 * やり直され、ci_repair に回らないことを固定する。
 */
import { describe, test, expect, mock, beforeEach } from 'bun:test';

const headSha = 'sha-current';
let checks: { name: string; bucket: string; link?: string }[] = [];
mock.module('./auto-merge-checks', () => ({
  // Mirrors the real module: auto-merge-pending-timeout imports readPrState.
  readPrState: async () => 'open',
  readMergeState: async () => 'BLOCKED',
  readHeadSha: async () => headSha,
  updatePrBranch: async () => true,
  readPrChecks: async () => checks,
  ghPath: () => 'gh',
}));

mock.module('./auto-merge-ci-attribution', () => ({
  readBaseFailingJobs: async () => new Set<string>(),
  splitInheritedFailures: (failed: string[]) => ({ inherited: [], own: failed }),
}));

const mockAttemptCiRepair = mock(async () => ({ bounced: true, attempt: 1 }));
mock.module('./ci-self-repair', () => ({
  attemptCiRepair: mockAttemptCiRepair,
  CI_REPAIR_CAUSE: 'ci_repair',
}));
mock.module('./self-verify-miss', () => ({ recordSelfVerifyMiss: async () => {} }));
mock.module('./auto-merge-exhaustion', () => ({
  EXHAUSTED_CAUSE: 'auto_merge_exhausted',
  resetExhaustedRecheckCooldowns: () => {},
  markExhausted: async () => {},
  decideTerminalState: async () => ({ skip: false }),
}));

const notifications: Array<{ type: string }> = [];
mock.module('./auto-merge-notify', () => ({
  notify: async (n: { type: string }) => {
    notifications.push(n);
  },
}));

const transitions: Array<{ cause: string; metadata: { signatures?: string[] } }> = [];
mock.module('./transition-recorder', () => ({
  recordTransition: async (t: (typeof transitions)[number]) => {
    transitions.push(t);
  },
}));

let priorRows: { metadata: string }[] = [];
mock.module('../../config/database', () => ({
  prisma: {
    workflowTransition: {
      findMany: async () => priorRows,
      findFirst: async () => null,
    },
    task: { findUnique: async () => ({ workflowStatus: 'verify_done' }) },
  },
}));
mock.module('../../config/logger', () => ({
  createLogger: () => ({ info: () => {}, error: () => {}, warn: () => {}, debug: () => {} }),
}));

const realChildProcess = await import('node:child_process');
const ghCalls: string[] = [];
let logs: Record<string, string> = {};
let runStates: Record<string, unknown> = {};
let rerunStderr: string | null = null;
mock.module('node:child_process', () => ({
  ...realChildProcess,
  exec: (cmd: string, _opts: unknown, cb: (err: Error | null, res?: unknown) => void) => {
    ghCalls.push(cmd);
    const ok = (stdout: string) => cb(null, { stdout, stderr: '' });
    if (/--json headSha/.test(cmd)) return ok(JSON.stringify({ headSha }));
    const run = cmd.match(/run view (\d+) --json jobs/)?.[1];
    if (run) {
      const state = runStates[run];
      return state ? ok(JSON.stringify(state)) : cb(new Error('gh: HTTP 502'));
    }
    const job = cmd.match(/run view --job (\d+)/)?.[1];
    if (job) return job in logs ? ok(logs[job]) : cb(new Error('no log'));
    if (/run rerun/.test(cmd) && rerunStderr !== null) {
      return cb(Object.assign(new Error('Command failed'), { stderr: rerunStderr }));
    }
    return ok('');
  },
}));

const { handleCiFailure } = await import('./auto-merge-ci-failure');
const { handleCancelledChecks } = await import('./auto-merge-cancelled-checks');

const candidate = {
  taskId: 2325,
  taskTitle: 'test task',
  prNumber: 2373,
  baseBranch: 'develop',
  cwd: '/repo',
  threshold: 0,
  completedAt: new Date(),
  mode: 'merge' as const,
};

const NAME = 'Quick Build Check';
const link = (run: number, job: number) => `https://github.com/o/r/actions/runs/${run}/job/${job}`;
const LOG_502 = 'Quick Build Check\tUNKNOWN STEP\t##[error]Error: Unexpected HTTP response: 502\n';

const step = (name: string, conclusion = 'failure') => ({ name, conclusion });
/** `gh run view --json jobs,attempt,status` for one job whose listed steps ran. */
const state = (steps: unknown[], attempt = 1, status = 'completed', jobId = 1) => ({
  jobs: [{ databaseId: jobId, steps }],
  attempt,
  status,
});

/** One failing check on run/job, with the log and run state gh reports for it. */
function fail(log: string | null, runState: unknown, runId = 900) {
  checks = [{ name: NAME, bucket: 'fail', link: link(runId, 1) }];
  logs = log === null ? {} : { '1': log };
  runStates = runState ? { [runId]: runState } : {};
}

const run = () => handleCiFailure(candidate, [NAME], async () => false);
const reruns = () => ghCalls.filter((c) => /run rerun/.test(c));
const headRow = [{ metadata: JSON.stringify({ headSha, runIds: ['800'] }) }];

/** The job was re-run once and nothing was booked as a code repair. */
function expectRerun(runId = 900) {
  expect(reruns()).toEqual([`gh run rerun ${runId} --failed`]);
  expect(mockAttemptCiRepair).not.toHaveBeenCalled();
  expect(transitions.map((t) => t.cause)).toEqual(['auto_merge_env_failure_rerun']);
}

/** Nothing was re-run and the failure reached ci_repair. */
function expectRepair() {
  expect(reruns()).toEqual([]);
  expect(transitions).toEqual([]);
  expect(mockAttemptCiRepair).toHaveBeenCalledTimes(1);
}

/** Neither re-run nor repair: the next tick decides. */
function expectWait() {
  expect(transitions).toEqual([]);
  expect(mockAttemptCiRepair).not.toHaveBeenCalled();
}

beforeEach(() => {
  checks = [];
  logs = {};
  runStates = {};
  rerunStderr = null;
  priorRows = [];
  ghCalls.length = 0;
  transitions.length = 0;
  notifications.length = 0;
  mockAttemptCiRepair.mockClear();
});

describe('準備の手順の一時的な失敗', () => {
  test('Setup Bun の 502 は修理に回さず1回やり直す', async () => {
    fail(LOG_502, state([step('Set up job', 'success'), step('Setup Bun')]));
    await run();
    expectRerun();
    expect(transitions[0].metadata.signatures).toEqual(['transient-setup']);
  });

  test('やり直しても同じ一時的な失敗なら修理に回す', async () => {
    fail(LOG_502, state([step('Setup Bun')], 2));
    await run();
    expectRepair();
  });

  test('記録が無くても attempt 2 はやり直さない', async () => {
    priorRows = [];
    fail(LOG_502, state([step('Setup Bun')], 2));
    await run();
    expectRepair();
  });

  test('attempt が読めなければ修理に回す', async () => {
    fail(LOG_502, { jobs: state([step('Setup Bun')]).jobs, status: 'completed' });
    await run();
    expectRepair();
  });

  test('同じ head の別の run は1回やり直す', async () => {
    priorRows = headRow;
    fail(LOG_502, state([step('Setup Bun')]), 901);
    await run();
    expectRerun(901);
  });

  test('接続の失敗は一時的とみなす', async () => {
    fail('error: read ECONNRESET', state([step('Run actions/checkout@11d5960a')]));
    await run();
    expectRerun();
  });

  test('CRLF のログと括弧付きの手順名を認める', async () => {
    fail(`start\r\nUnexpected HTTP response: 503\r\n`, state([step('Setup Node.js (Windows)')]));
    await run();
    expectRerun();
  });

  test.each(['Setup test database', 'Setup Bunny', 'Install backend dependencies'])(
    '一覧に無い手順の 5xx は修理に回す: %s',
    async (name) => {
      fail(LOG_502, state([step(name)]));
      await run();
      expectRepair();
    },
  );

  test('5xx も接続の失敗も無ければ修理に回す', async () => {
    fail('error: package "left-pad" not found (line 502)', state([step('Setup Bun')]));
    await run();
    expectRepair();
  });

  test.each([
    ['テストだけ', [step('Run backend gate suite with coverage')]],
    ['準備とテストの両方', [step('Setup Bun'), step('Run tests in shuffled order')]],
  ])('テストの手順の失敗は修理に回す: %s', async (_n, steps) => {
    fail(LOG_502, state(steps));
    await run();
    expectRepair();
  });

  test('一時的でない job が混じれば修理に回す', async () => {
    checks = [
      { name: NAME, bucket: 'fail', link: link(900, 1) },
      { name: 'Test Backend', bucket: 'fail', link: link(900, 2) },
    ];
    logs = { '1': LOG_502, '2': '3 fail' };
    runStates = { '900': state([step('Setup Bun')]) };
    await handleCiFailure(candidate, [NAME, 'Test Backend'], async () => false);
    expectRepair();
  });

  test.each([
    ['読み取り失敗', null],
    ['jobs が無い', { attempt: 1, status: 'completed' }],
    ['手順が空', state([])],
  ])('job 一覧が読めなければ修理に回す: %s', async (_n, runState) => {
    fail(LOG_502, runState);
    await run();
    expectRepair();
  });

  test('空のログは修理に回す', async () => {
    fail('', state([step('Setup Bun')]));
    await run();
    expectRepair();
  });

  test('run が実行中なら修理に回さず待つ', async () => {
    fail(LOG_502, state([step('Setup Bun')], 1, 'in_progress'));
    await run();
    expect(reruns()).toEqual([]);
    expectWait();
  });

  test('ログがまだ読めない実行中の run は待つ', async () => {
    fail(null, state([step('Setup Bun')], 1, 'in_progress'));
    await run();
    expect(reruns()).toEqual([]);
    expectWait();
  });

  test('再実行直後の古い job は待つ', async () => {
    fail(LOG_502, state([], 2, 'queued', 999));
    await run();
    expect(reruns()).toEqual([]);
    expectWait();
  });

  test('実行中の拒否は修理に回さず待つ', async () => {
    fail(LOG_502, state([step('Setup Bun')]));
    rerunStderr = 'run 900 cannot be rerun; This workflow is already running';
    await run();
    expect(reruns()).toHaveLength(1);
    expectWait();
  });

  test('恒久的な拒否は修理に回す', async () => {
    fail(LOG_502, state([step('Setup Bun')]));
    rerunStderr = 'run 900 cannot be rerun';
    await run();
    expect(transitions).toEqual([]);
    expect(mockAttemptCiRepair).toHaveBeenCalledTimes(1);
  });
});

describe('runner が付かない取り消し', () => {
  const cancelled = [{ name: NAME, bucket: 'cancel', link: link(900, 1) }];

  test('runner が付かない取り消しは1回やり直す', async () => {
    runStates = { '900': state([]) };
    expect(await handleCancelledChecks(candidate, cancelled)).toBeNull();
    expect(reruns()).toEqual(['gh run rerun 900 --failed']);
    expect(transitions.map((t) => t.cause)).toEqual(['auto_merge_cancelled_rerun']);
    expect(mockAttemptCiRepair).not.toHaveBeenCalled();
  });

  test('手順0の取り消しは2回目をやり直さず知らせる', async () => {
    runStates = { '900': state([], 2) };
    expect(await handleCancelledChecks(candidate, cancelled)).toBeNull();
    expect(reruns()).toEqual([]);
    expect(transitions).toEqual([]);
    expect(notifications.map((n) => n.type)).toEqual(['auto_merge_runner_unavailable']);
    expect(mockAttemptCiRepair).not.toHaveBeenCalled();
  });

  test.each([
    ['attempt が無い', { jobs: state([]).jobs }],
    ['run が読めない', null],
  ])('attempt が読めない取り消しは待つ: %s', async (_n, runState) => {
    runStates = runState ? { '900': runState } : {};
    expect(await handleCancelledChecks(candidate, cancelled)).toBeNull();
    expect(reruns()).toEqual([]);
    expect(transitions).toEqual([]);
    expect(notifications).toEqual([]);
  });
});

// Constraint 1 is per run: a step-ran cancellation in ANOTHER run must not give
// a step-less run that was already re-run one more attempt.
describe('異なる run の取り消しが混在する場合', () => {
  const STEPLESS: unknown[] = [];
  const RAN = [step('Set up job', 'success')];
  const MID_TEST = [step('Run backend gate suite with coverage', 'cancelled')];
  /** [run id, steps of its cancelled job, attempt (null = gh reports none)] */
  type Run = [number, unknown[], number | null];

  function cancel(runs: Run[]) {
    runStates = Object.fromEntries(
      runs.map(([id, steps, attempt]) => [
        id,
        {
          jobs: [{ databaseId: id, steps }],
          status: 'completed',
          ...(attempt === null ? {} : { attempt }),
        },
      ]),
    );
    return runs.map(([id]) => ({ name: `Job ${id}`, bucket: 'cancel', link: link(id, id) }));
  }

  test.each<[string, Run[], number[]]>([
    [
      '再実行済みの手順0と手順実行済み',
      [
        [777, STEPLESS, 2],
        [888, RAN, 1],
      ],
      [888],
    ],
    [
      '手動再実行後の手順0とテスト途中の取り消し',
      [
        [777, STEPLESS, 2],
        [888, MID_TEST, 1],
      ],
      [888],
    ],
    [
      'attempt 3 の手順0と手順実行済み',
      [
        [777, STEPLESS, 3],
        [888, RAN, 1],
      ],
      [888],
    ],
    [
      '再実行済みの手順0が2件と手順実行済み',
      [
        [777, STEPLESS, 2],
        [888, STEPLESS, 2],
        [999, RAN, 1],
      ],
      [999],
    ],
    [
      '初回の手順0と手順実行済み',
      [
        [777, STEPLESS, 1],
        [888, RAN, 1],
      ],
      [777, 888],
    ],
  ])('再実行してよい run だけやり直す: %s', async (_n, runs, expected) => {
    expect(await handleCancelledChecks(candidate, cancel(runs))).toBeNull();
    expect(reruns()).toEqual(expected.map((id) => `gh run rerun ${id} --failed`));
    expect(transitions).toHaveLength(1);
    expect((transitions[0].metadata as { runIds?: string[] }).runIds).toEqual(expected.map(String));
    expect(mockAttemptCiRepair).not.toHaveBeenCalled();
  });

  // An unreadable run is skipped, not the whole batch, once another run ran a step.
  /** `ids`: runs whose jobs cannot be read at all. */
  const unreadable = (runs: Run[], ids: number[]) => {
    const cancelled = cancel(runs);
    for (const id of ids) delete runStates[String(id)];
    return cancelled;
  };

  test.each<[string, Run[], number[], number[]]>([
    [
      'attempt が読めない手順0と手順実行済み',
      [
        [777, STEPLESS, null],
        [888, RAN, 1],
      ],
      [],
      [888],
    ],
    [
      'jobs が読めない run と手順実行済み',
      [
        [777, STEPLESS, 2],
        [888, RAN, 1],
      ],
      [777],
      [888],
    ],
    [
      '読めない run・初回の手順0・手順実行済み',
      [
        [777, STEPLESS, 1],
        [888, STEPLESS, 1],
        [999, RAN, 1],
      ],
      [777],
      [888, 999],
    ],
  ])('読めない run だけを飛ばしてやり直す: %s', async (_n, runs, broken, expected) => {
    expect(await handleCancelledChecks(candidate, unreadable(runs, broken))).toBeNull();
    expect(reruns()).toEqual(expected.map((id) => `gh run rerun ${id} --failed`));
    expect((transitions[0].metadata as { runIds?: string[] }).runIds).toEqual(expected.map(String));
    expect(mockAttemptCiRepair).not.toHaveBeenCalled();
  });

  test.each<[string, Run[], number[]]>([
    [
      'jobs が読めない',
      [
        [777, STEPLESS, 1],
        [888, STEPLESS, 1],
      ],
      [777],
    ],
    [
      'attempt が読めない',
      [
        [777, STEPLESS, null],
        [888, STEPLESS, 1],
      ],
      [],
    ],
  ])('手順が走った run が無ければ全体を待つ: %s', async (_n, runs, broken) => {
    expect(await handleCancelledChecks(candidate, unreadable(runs, broken))).toBeNull();
    expect(reruns()).toEqual([]);
    expect(transitions).toEqual([]);
    expect(notifications).toEqual([]);
  });
});
