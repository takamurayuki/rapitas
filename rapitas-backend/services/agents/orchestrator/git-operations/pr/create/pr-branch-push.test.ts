/**
 * pr-branch-push tests
 *
 * Through createPullRequest: a failed push keeps the masked hook output apart
 * from `error`, and a branch already on the remote is not pushed again
 * (task 1862: task 1654 failed three times with the reason thrown away).
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';

type Scripted = string | Error;
let calls: Array<{ cmd: string; opts?: { maxBuffer?: number } }> = [];
let script: Array<{ match: RegExp; result: Scripted }> = [];
let created: string[][] = [];

const execFileDouble = (
  file: string,
  args: string[],
  opts: { maxBuffer?: number },
  cb: (e: Error | null, r?: unknown) => void,
) => {
  const cmd = [file, ...args].join(' ');
  calls.push({ cmd, opts });
  const hit = script.find((s) => s.match.test(cmd));
  if (hit?.result instanceof Error) cb(hit.result);
  else cb(null, { stdout: hit?.result ?? '', stderr: '' });
};
const unexpected = (): never => {
  throw new Error('not expected in this test');
};
// NOTE: bun mock.module is process-global, so every child_process export is mirrored.
for (const specifier of ['child_process', 'node:child_process']) {
  mock.module(specifier, () => ({ execFile: execFileDouble, exec: unexpected, spawn: unexpected }));
}
const silent = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
mock.module('../../../../../../config/logger', () => ({ createLogger: () => silent }));
mock.module('../../../../../github/gh-client', () => ({
  runGhCommand: unexpected,
  runGhCommandWithBody: async (args: string[]) => {
    created.push(args);
    return 'https://github.com/x/y/pull/7';
  },
}));
mock.module('../../../../../analytics/test-correlation/test-correlation-pr-scan-hook', () => ({
  scanPrTestRiskAfterCreate: async () => {},
}));

const { createPullRequest } = await import('../pr-create-ops');

const BRANCH = 'feature/t1654-update-config-task';
// NOTE: a path that does not exist, so no code under test can push for real.
const CWD = '/nonexistent/t1862';
const A = 'a'.repeat(40);
const B = 'b'.repeat(40);

const pushError = (stdout: string, stderr: string): Error =>
  Object.assign(new Error(`Command failed: git push -u origin ${BRANCH}\n${stderr}`), {
    stdout,
    stderr,
  });
const create = () => createPullRequest(CWD, 't', 'b', 'develop', BRANCH);
const pushes = () => calls.filter((c) => c.cmd.startsWith('git push'));
const heads = (local: Scripted, remote: Scripted) => [
  { match: /git rev-parse refs\/heads\//, result: local },
  { match: /git ls-remote origin /, result: remote },
];
const listed = (sha: string, ref = `refs/heads/${BRANCH}`) => `${sha}\t${ref}\n`;
const failPush = (error: Error) => {
  script.push({ match: /^git push/, result: error });
};
const outputOf = (res: object) => (res as { pushOutput?: string }).pushOutput;
// Assembled at runtime so the source holds nothing the secret scan reads as a key.
const pemEdge = (edge: string) => `-----${edge} RSA ${['PRIVATE', 'KEY'].join(' ')}-----`;

beforeEach(() => {
  calls = [];
  created = [];
  script = [{ match: /git branch --list develop/, result: 'develop\n' }];
});

describe('a failed push', () => {
  test('hook failure keeps the hook message in pushOutput', async () => {
    const stderr = "error: failed to push some refs to 'https://github.com/x/y'\n";
    const error = pushError(
      '.next/dev/types/validator.ts(5,50): error TS6196\n❌ Frontend typecheck failed\n',
      stderr,
    );
    failPush(error);

    const res = await create();

    expect(res.success).toBe(false);
    expect(res.error).toBe(error.message);
    expect(outputOf(res)).toContain('[stdout]');
    expect(outputOf(res)).toContain('❌ Frontend typecheck failed');
    expect(outputOf(res)).toContain('error TS6196');
    expect(outputOf(res)).toContain('failed to push some refs');
    expect(created).toHaveLength(0);
  });

  test('auth and network failures keep the same error text', async () => {
    for (const stderr of [
      "fatal: Authentication failed for 'https://github.com/x/y'\n",
      "fatal: unable to access 'https://github.com/x/y': Could not resolve host\n",
    ]) {
      script = [{ match: /git branch --list develop/, result: 'develop\n' }];
      const error = pushError('', stderr);
      failPush(error);

      const res = await create();

      expect(res.error).toBe(error.message);
      expect(outputOf(res)).toBe(`[stderr]\n${stderr.trimEnd()}`);
    }
  });

  test('no output yields no pushOutput', async () => {
    failPush(new Error('spawn git ENOENT'));

    const res = await create();

    expect(res.error).toBe('spawn git ENOENT');
    expect(outputOf(res)).toBeUndefined();
  });

  test('a secret straddling the tail cut is masked', async () => {
    // Built at runtime and low-entropy, so the secret scanner does not flag the source.
    const token = `ghs_${'a'.repeat(36)}`;
    const stdout = `${'x'.repeat(100)} ${token} ${'y'.repeat(2_980)}`;
    failPush(pushError(stdout, 'error: failed\n'));

    const res = await create();

    expect(outputOf(res)).not.toContain('a'.repeat(10));
    expect(outputOf(res)!.length).toBeLessThanOrEqual(4_100);
  });

  test('secret shapes are masked in both the output and the error text', async () => {
    const body = 'a1'.repeat(20);
    const secrets = [
      `gho_${body}`,
      `sk-ant-${body}`,
      `sk-proj-${body}`,
      `AIza${body}`,
      `npm_${body}`,
      `https://${body}@github.com/x/y`,
      `Authorization: Basic ${body}`,
      `Authorization: token ${body}`,
      `password: ${body}`,
      `"token": "${body}"`,
      `${pemEdge('BEGIN')}\n${body}\n${pemEdge('END')}`,
      `\u001b[31mAPI_KEY=${body}\u001b[0m`,
    ];
    for (const secret of secrets) {
      script = [{ match: /git branch --list develop/, result: 'develop\n' }];
      failPush(pushError(`${secret}\n`, `fatal: ${secret}\n`));

      const res = await create();

      expect(`${secret.slice(0, 12)} ${outputOf(res)}`).not.toContain(body);
      expect(res.error).not.toContain(body);
      expect(outputOf(res)).not.toContain('\u001b');
    }
  });

  test('a large hook output cannot overflow the buffer and replace the reason', async () => {
    await create();

    expect(pushes()[0].opts?.maxBuffer).toBe(16 * 1024 * 1024);
  });
});

describe('a branch already on the remote', () => {
  test('same commit with no PR creates the PR without pushing', async () => {
    script.push(...heads(`${A}\n`, listed(A)));

    const res = await create();

    expect(res.success).toBe(true);
    expect(pushes()).toHaveLength(0);
    expect(created).toHaveLength(1);
  });

  test('a local branch ahead of the remote is pushed', async () => {
    script.push(...heads(`${B}\n`, listed(A)));

    await create();

    expect(pushes()).toHaveLength(1);
    expect(created).toHaveLength(1);
  });

  test('empty heads never count as equal', async () => {
    const cases: Array<[Scripted, Scripted]> = [
      ['', ''],
      [`${A}\n`, ''],
      ['', listed(A)],
      ['HEAD\n', listed('HEAD')],
      [`${A}\n`, listed(A, `refs/remotes/o/refs/heads/${BRANCH}`)],
      [new Error('rev-parse failed'), listed(A)],
      [`${A}\n`, new Error('ls-remote failed')],
    ];
    for (const [local, remote] of cases) {
      calls = [];
      script = [
        { match: /git branch --list develop/, result: 'develop\n' },
        ...heads(local, remote),
      ];

      await create();

      expect(pushes()).toHaveLength(1);
    }
  });
});
