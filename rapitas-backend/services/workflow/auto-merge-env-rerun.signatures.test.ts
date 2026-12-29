/**
 * auto-merge-env-rerun 印の入口テスト
 *
 * frozen install の tarball 展開失敗と idle テストの単独失敗が、
 * handleEnvFailureRerun / handleCiFailure の本番の入口で「1回だけやり直す」
 * 扱いになり、再失敗・他テストの同時失敗は ci_repair に回ることを固定する。
 */
import { describe, test, expect, mock, beforeEach } from 'bun:test';

const mockReadMergeState = mock(() => Promise.resolve<string | null>('BLOCKED'));
const mockReadHeadSha = mock(() => Promise.resolve<string | null>('sha-current'));
const mockUpdatePrBranch = mock(() => Promise.resolve(true));
const mockReadPrChecks = mock(() =>
  Promise.resolve<{ name: string; bucket: string; link?: string }[] | null>([]),
);
mock.module('./auto-merge-checks', () => ({
  // Mirrors the real module: auto-merge-pending-timeout imports readPrState.
  readPrState: async () => 'open',
  readMergeState: mockReadMergeState,
  readHeadSha: mockReadHeadSha,
  updatePrBranch: mockUpdatePrBranch,
  readPrChecks: mockReadPrChecks,
  ghPath: () => 'gh',
}));

// Base-branch attribution (ba42bb57): default = nothing red on base, so every
// failure is the PR's own and the legacy paths below are unchanged.
let baseFailing = new Set<string>();
mock.module('./auto-merge-ci-attribution', () => ({
  readBaseFailingJobs: () => Promise.resolve(baseFailing),
  splitInheritedFailures: (failed: string[], base: Set<string>) => ({
    inherited: failed.filter((n) => base.has(n)),
    own: failed.filter((n) => !base.has(n)),
  }),
}));

const mockAttemptCiRepair = mock(() =>
  Promise.resolve<{ bounced: boolean; attempt?: number }>({ bounced: true, attempt: 1 }),
);
mock.module('./ci-self-repair', () => ({
  attemptCiRepair: mockAttemptCiRepair,
  CI_REPAIR_CAUSE: 'ci_repair',
}));

const mockMarkExhausted = mock(() => Promise.resolve());
mock.module('./auto-merge-exhaustion', () => ({
  EXHAUSTED_CAUSE: 'auto_merge_exhausted',
  resetExhaustedRecheckCooldowns: () => {},
  markExhausted: mockMarkExhausted,
  decideTerminalState: () => Promise.resolve({ skip: false }),
}));

const mockNotify = mock(() => Promise.resolve());
mock.module('./auto-merge-notify', () => ({ notify: mockNotify }));

const mockRecordTransition = mock(() => Promise.resolve());
mock.module('./transition-recorder', () => ({
  recordTransition: mockRecordTransition,
}));

const mockPrisma = {
  workflowTransition: {
    findMany: mock(() => Promise.resolve<{ metadata: string }[]>([])),
    findFirst: mock(() => Promise.resolve<{ metadata: string } | null>(null)),
  },
};
mock.module('../../config/database', () => ({ prisma: mockPrisma }));

mock.module('../../config/logger', () => ({
  createLogger: () => ({ info: () => {}, error: () => {}, warn: () => {}, debug: () => {} }),
}));

// gh CLI stand-in for the env-failure rerun path: `run view --job N --log-failed`
// returns ghLogs[N]; `run rerun` is recorded. Plain promisify resolves the object
// passed as the callback's 2nd argument, matching `{ stdout }` destructuring.
const realChildProcess = await import('node:child_process');
const ghCalls: string[] = [];
let ghLogs: Record<string, string | Error> = {};
let ghRerunFails = false;
// run id -> headSha returned by `gh run view <id> --json headSha` (default: the PR head).
let ghRunHeads: Record<string, string | Error> = {};
mock.module('node:child_process', () => ({
  ...realChildProcess,
  exec: (cmd: string, _opts: unknown, cb: (err: Error | null, res?: unknown) => void) => {
    ghCalls.push(cmd);
    const runHead = cmd.match(/run view (\d+) --json headSha/)?.[1];
    if (runHead) {
      const h = ghRunHeads[runHead] ?? 'sha-current';
      if (h instanceof Error) return cb(h);
      return cb(null, { stdout: JSON.stringify({ headSha: h }), stderr: '' });
    }
    const job = cmd.match(/run view --job (\d+)/)?.[1];
    if (job) {
      const v = ghLogs[job];
      if (v === undefined || v instanceof Error) return cb(v ?? new Error('no log'));
      return cb(null, { stdout: v, stderr: '' });
    }
    if (/run rerun/.test(cmd) && ghRerunFails) return cb(new Error('rerun refused'));
    return cb(null, { stdout: '', stderr: '' });
  },
}));

const { handleCiFailure } = await import('./auto-merge-ci-failure');
const { handleEnvFailureRerun } = await import('./auto-merge-env-rerun');
const { ENV_FAILURE_RERUN_CAUSE } = await import('./auto-merge-env-rerun');

const candidate = {
  taskId: 556,
  taskTitle: 'test task',
  prNumber: 339,
  baseBranch: 'develop',
  cwd: '/repo',
  threshold: 0,
  completedAt: new Date(),
  mode: 'merge' as const,
};

const tryHandleConflictFalse = mock(() => Promise.resolve(false));

beforeEach(() => {
  mockReadMergeState.mockReset().mockResolvedValue('BLOCKED');
  mockReadHeadSha.mockReset().mockResolvedValue('sha-current');
  mockUpdatePrBranch.mockReset().mockResolvedValue(true);
  mockAttemptCiRepair.mockReset().mockResolvedValue({ bounced: true, attempt: 1 });
  mockMarkExhausted.mockReset().mockResolvedValue(undefined);
  mockNotify.mockReset().mockResolvedValue(undefined);
  mockRecordTransition.mockReset().mockResolvedValue(undefined);
  mockPrisma.workflowTransition.findMany.mockReset().mockResolvedValue([]);
  mockPrisma.workflowTransition.findFirst.mockReset().mockResolvedValue(null);
  mockReadPrChecks.mockReset().mockResolvedValue([]);
  tryHandleConflictFalse.mockClear();
  baseFailing = new Set<string>();
  ghCalls.length = 0;
  ghLogs = {};
  ghRerunFails = false;
  ghRunHeads = {};
});

const EM = '\u2014';
const link = (run: number, job: number) => `https://github.com/o/r/actions/runs/${run}/job/${job}`;
const FROZEN_LOG = `Frozen Install Verification\tBackend ${EM} frozen install\t2026-12-16T10:00:00Z error: Fail extracting tarball for "@prisma/client"`;
const IDLE = 'a command that keeps printing is not stopped by the idle limit';
const winLine = (t: string) =>
  `Check Rust Code (Windows)\tTest the root script tools (Windows)\t2026-12-16T10:00:00Z ${t}`;
const IDLE_ONLY = [winLine(`\u2716 ${IDLE}`), winLine('\u2139 fail 1')].join('\n');
const IDLE_PLUS_OTHER = [
  winLine(`\u2716 ${IDLE}`),
  winLine('\u2716 another test'),
  winLine('\u2139 fail 2'),
].join('\n');
const reruns = () => ghCalls.filter((c) => /run rerun/.test(c));

function fail(name: string, logText: string, runId = 900) {
  mockReadPrChecks.mockResolvedValue([{ name, bucket: 'fail', link: link(runId, 1) }]);
  ghLogs = { '1': logText };
}

describe('handleEnvFailureRerun — frozen install の tarball 展開失敗', () => {
  test('handleEnvFailureRerun reruns a frozen install tarball failure once', async () => {
    fail('Frozen Install Verification', FROZEN_LOG);
    const handled = await handleEnvFailureRerun(candidate, ['Frozen Install Verification']);
    expect(handled).toBe(true);
    expect(reruns()).toEqual(['gh run rerun 900 --failed']);
    const rt = mockRecordTransition.mock.calls[0][0] as {
      cause: string;
      metadata: { signatures: string[] };
    };
    expect(rt.cause).toBe(ENV_FAILURE_RERUN_CAUSE);
    expect(rt.metadata.signatures).toEqual(['frozen-install-tarball-extract']);
  });

  test('同じ head で消費済みなら再実行せず false を返す', async () => {
    fail('Frozen Install Verification', FROZEN_LOG);
    mockPrisma.workflowTransition.findMany.mockResolvedValue([
      { metadata: JSON.stringify({ headSha: 'sha-current', runIds: ['900'] }) },
    ]);
    const handled = await handleEnvFailureRerun(candidate, ['Frozen Install Verification']);
    expect(handled).toBe(false);
    expect(reruns()).toEqual([]);
  });
});

describe('handleEnvFailureRerun — ログを読めない場合', () => {
  test('ログ取得に失敗したら再実行せず false を返す', async () => {
    fail('Frozen Install Verification', FROZEN_LOG);
    ghLogs = { '1': new Error('log expired') };
    const handled = await handleEnvFailureRerun(candidate, ['Frozen Install Verification']);
    expect(handled).toBe(false);
    expect(reruns()).toEqual([]);
  });
});

describe('handleCiFailure — idle テストの単独失敗', () => {
  const NAME = 'Check Rust Code (Windows)';

  test('handleCiFailure reruns once when only the idle test failed', async () => {
    fail(NAME, IDLE_ONLY);
    await handleCiFailure(candidate, [NAME], tryHandleConflictFalse);
    expect(reruns()).toEqual(['gh run rerun 900 --failed']);
    expect(mockAttemptCiRepair).not.toHaveBeenCalled();
    const rt = mockRecordTransition.mock.calls[0][0] as { metadata: { signatures: string[] } };
    expect(rt.metadata.signatures).toEqual(['root-script-idle-test-flake']);
  });

  test('handleCiFailure escalates when rerun already spent', async () => {
    fail(NAME, IDLE_ONLY);
    mockPrisma.workflowTransition.findMany.mockResolvedValue([
      { metadata: JSON.stringify({ headSha: 'sha-current', runIds: ['900'] }) },
    ]);
    await handleCiFailure(candidate, [NAME], tryHandleConflictFalse);
    expect(reruns()).toEqual([]);
    expect(mockAttemptCiRepair).toHaveBeenCalledTimes(1);
  });

  test.each([
    ['fail 1 と fail 2 が同居', [`\u2716 ${IDLE}`, '\u2139 fail 1', '\u2139 fail 2']],
    ['指定名の別名', [`\u2716 ${IDLE} regression`, '\u2139 fail 1']],
  ])('handleCiFailure sends %s to ci_repair', async (_n, texts) => {
    fail(NAME, texts.map(winLine).join('\n'));
    await handleCiFailure(candidate, [NAME], tryHandleConflictFalse);
    expect(reruns()).toEqual([]);
    expect(mockAttemptCiRepair).toHaveBeenCalledTimes(1);
  });

  test('handleCiFailure sends other failing tests to ci_repair', async () => {
    fail(NAME, IDLE_PLUS_OTHER);
    await handleCiFailure(candidate, [NAME], tryHandleConflictFalse);
    expect(reruns()).toEqual([]);
    expect(mockRecordTransition).not.toHaveBeenCalled();
    expect(mockAttemptCiRepair).toHaveBeenCalledTimes(1);
  });
});

describe('handleCiFailure — gh run rerun の拒否', () => {
  test('gh run rerun が拒否される → 記録せず ci_repair に回すこと', async () => {
    fail('Check Rust Code (Windows)', IDLE_ONLY);
    ghRerunFails = true;
    await handleCiFailure(candidate, ['Check Rust Code (Windows)'], tryHandleConflictFalse);
    expect(ghCalls.filter((c) => /run rerun/.test(c))).toEqual(['gh run rerun 900 --failed']); // attempted once, then refused
    expect(mockRecordTransition).not.toHaveBeenCalled();
    expect(mockAttemptCiRepair).toHaveBeenCalledTimes(1);
  });
});

describe('Test Backend の登録簿（ci-gate-tests.txt）', () => {
  test('check-unlisted-tests: この入口テストは必須ゲートの登録簿に載り、未登録に数えられない', async () => {
    const { loadUnlistedInput, runCheck } = await import('../../scripts/check-unlisted-tests');
    const root = new URL('../../', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
    const self = 'services/workflow/auto-merge-env-rerun.signatures.test.ts';
    const input = loadUnlistedInput(root);
    expect(input.manifests[0]).toContain(self);
    expect(runCheck(root, undefined, () => {})).toBe(0);
  });
});
