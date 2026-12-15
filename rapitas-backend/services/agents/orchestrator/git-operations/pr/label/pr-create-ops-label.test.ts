/**
 * createPullRequest のラベル付与経路テスト
 *
 * git / gh はすべて差し替える(本物の GitHub・稼働中のサーバーには触れない)。
 * 判定の規則そのものは pr-commit-label.test.ts が担当する。
 */
import { describe, test, expect, mock, beforeEach } from 'bun:test';

let calls: string[][] = [];
let script: Array<{ match: RegExp; result: string | Error }> = [];
let warns: string[] = [];
let ghCreateResult: string | Error = '';

function runScripted(argv: string[]): { stdout: string; stderr: string } {
  calls.push(argv);
  const cmd = argv.join(' ');
  const hit = script.find((s) => s.match.test(cmd));
  if (!hit) return { stdout: '', stderr: '' };
  if (hit.result instanceof Error) throw hit.result;
  return { stdout: hit.result, stderr: '' };
}

type ExecCallback = (e: Error | null, r?: unknown) => void;
const execFileMockImpl = (file: string, args: unknown, opts: unknown, cb?: ExecCallback) => {
  const callback = (typeof opts === 'function' ? opts : cb) as ExecCallback;
  // The gh binary may be an absolute path; normalise so matchers stay readable.
  const bin = /gh(\.exe)?$/i.test(file) ? 'gh' : file;
  try {
    callback(null, runScripted([bin, ...(Array.isArray(args) ? (args as string[]) : [])]));
  } catch (err) {
    callback(err as Error);
  }
};
const unexpected = (): never => {
  throw new Error('exec/spawn is not expected in these tests');
};
const childProcessMock = () => ({
  execFile: execFileMockImpl,
  exec: unexpected,
  spawn: unexpected,
});
mock.module('child_process', childProcessMock);
mock.module('node:child_process', childProcessMock);
mock.module('../../../../../../config/logger', () => ({
  createLogger: () => ({
    info: () => {},
    error: () => {},
    warn: (...args: unknown[]) => {
      warns.push(String(args[args.length - 1]));
    },
  }),
}));
mock.module('../../../../../github/gh-client', () => ({
  runGhCommand: async (): Promise<string> => {
    throw new Error('runGhCommand is not expected');
  },
  runGhCommandWithBody: async (): Promise<string> => {
    if (ghCreateResult instanceof Error) throw ghCreateResult;
    return ghCreateResult;
  },
}));
mock.module('../../../../../analytics/test-correlation/test-correlation-pr-scan-hook', () => ({
  scanPrTestRiskAfterCreate: async (): Promise<void> => {},
}));

const { createPullRequest } = await import('../pr-create-ops');

const HEAD = 'feature/t7-label';
const TITLE = '[Task-7] ラベル';
const PR_URL = 'https://github.com/x/y/pull/77';
const AUTO = 'feat(task-7): ラベル';

const baseScript = (log: string | Error) => [
  { match: /^git branch --list develop$/, result: 'develop\n' },
  { match: /^git log /, result: log },
];
const run = () => createPullRequest('/repo', TITLE, 'body', 'develop', HEAD);
const labelCalls = () => calls.filter((c) => c.includes('--add-label'));
const logCalls = () => calls.filter((c) => c[0] === 'git' && c[1] === 'log');

beforeEach(() => {
  calls = [];
  script = [];
  warns = [];
  ghCreateResult = PR_URL;
  delete process.env.RAPITAS_EVAL_MODE;
});

describe('createPullRequest — コミット種類のラベル付与', () => {
  test('決めたラベルを作成直後の gh pr edit に渡すこと', async () => {
    script = baseScript(`fix(task-7): 直す\n${AUTO}\n`);

    const res = await run();

    expect(res).toEqual({ success: true, prUrl: PR_URL, prNumber: 77 });
    expect(labelCalls()).toEqual([['gh', 'pr', 'edit', '77', '--add-label', 'bug']]);
  });

  test('push したブランチと target の差分だけを読むこと', async () => {
    script = baseScript('fix: a\n');

    await run();

    expect(logCalls()).toEqual([
      [
        'git',
        'log',
        '--first-parent',
        '--no-merges',
        '--format=%s',
        `origin/develop..refs/heads/${HEAD}`,
        '--',
      ],
    ]);
  });

  test('分岐で別名ブランチを push した場合はその名前の差分を読むこと', async () => {
    script = [
      ...baseScript('fix: a\n'),
      { match: new RegExp(`^git push -u origin ${HEAD}$`), result: new Error('[rejected]') },
      { match: /^git rev-parse --short HEAD$/, result: 'abc123\n' },
    ];

    await run();

    expect(logCalls()[0]).toContain(`origin/develop..refs/heads/${HEAD}-abc123`);
  });

  test('draft の PR にもラベルを付けること', async () => {
    script = baseScript(`${AUTO}\n`);

    await createPullRequest('/repo', TITLE, 'body', 'develop', HEAD, true);

    expect(labelCalls()).toEqual([['gh', 'pr', 'edit', '77', '--add-label', 'enhancement']]);
  });

  test('ラベル付与が失敗しても PR 作成は成功のままで、理由を warn に残すこと', async () => {
    script = [
      ...baseScript('fix: a\n'),
      { match: /--add-label/, result: new Error("could not add label: 'bug' not found") },
    ];

    const res = await run();

    expect(res).toEqual({ success: true, prUrl: PR_URL, prNumber: 77 });
    expect(labelCalls().length).toBe(1);
    expect(warns.some((w) => /Failed to add label "bug" to PR #77/.test(w))).toBe(true);
  });

  test('コミット件名の読み取りが失敗しても成功のままで、gh を呼ばず warn に残すこと', async () => {
    script = baseScript(new Error('unknown revision origin/develop'));

    const res = await run();

    expect(res.success).toBe(true);
    expect(labelCalls()).toEqual([]);
    expect(warns.some((w) => /Failed to read commit subjects for PR #77/.test(w))).toBe(true);
  });

  test.each([
    ['読めない件名', 'update files\n'],
    ['コミット0件', ''],
  ])('%s のときはラベルを付けないこと', async (_name, log) => {
    script = baseScript(log);

    const res = await run();

    expect(res.success).toBe(true);
    expect(labelCalls()).toEqual([]);
  });

  test('既存 PR を再利用した場合はラベルに触れないこと', async () => {
    script = [
      ...baseScript('fix: a\n'),
      {
        match: /pr list --head/,
        result: JSON.stringify({ number: 5, url: PR_URL, baseRefName: 'develop', title: TITLE }),
      },
    ];

    const res = await run();

    expect(res).toEqual({ success: true, prUrl: PR_URL, prNumber: 5 });
    expect(logCalls()).toEqual([]);
    expect(labelCalls()).toEqual([]);
  });

  test('PR 作成に失敗した場合はラベル処理をしないこと', async () => {
    ghCreateResult = new Error('gh: pr create failed');
    script = baseScript('fix: a\n');

    const res = await run();

    expect(res.success).toBe(false);
    expect(logCalls()).toEqual([]);
    expect(labelCalls()).toEqual([]);
  });
});
