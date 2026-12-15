/**
 * pr-merge-ops-failure.test
 *
 * mergePullRequest failure paths of task 1939 (PR #2114): a conflict whose error text carries
 * the `--match-head-commit <sha>` command line must not be reported as a moved head.
 */
import { describe, test, expect, mock, beforeEach } from 'bun:test';

mock.module('../../../../../config/logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }),
}));

type ExecCall = { file: string; args: string[] };
const execCalls: ExecCall[] = [];
let script: (args: string[]) => { stdout: string } | Error = () => ({ stdout: '' });
mock.module('child_process', () => ({
  execFile: (
    file: string,
    args: string[],
    _opts: unknown,
    cb: (err: Error | null, out?: { stdout: string; stderr: string }) => void,
  ) => {
    execCalls.push({ file, args });
    const r = script(args);
    if (r instanceof Error) cb(r);
    else cb(null, { stdout: r.stdout, stderr: '' });
  },
}));
mock.module('../worktree/worktree-guard', () => ({
  isPrimaryWorkTree: () => Promise.resolve(false),
  findConflictingWorktreeForBranch: () => Promise.resolve(null),
  recoverFromUnresolvedMerge: () => Promise.resolve(),
}));
mock.module('../../../../github/gh-retry', () => ({
  isHeadBehindError: () => false,
  isAlreadyUpToDate: () => false,
}));
mock.module('./gh-cli-path', () => ({ ghPath: () => 'gh' }));

const { mergePullRequest } = await import('./pr-merge-ops');

/** The real shape of an execFile failure: the command line, then gh's stderr. */
const mergeFailure = (stderr: string) =>
  new Error(
    `Command failed: gh pr merge 9 --merge --delete-branch --repo owner/repo2 --match-head-commit pinned\n${stderr}`,
  );

const gh = (mergeStderr: string, readback: unknown | Error) => (args: string[]) => {
  if (args[1] === 'merge') return mergeFailure(mergeStderr);
  if (args.includes('commits')) return { stdout: '1' };
  if (args.includes('headRefOid,mergeStateStatus'))
    return readback instanceof Error ? readback : { stdout: JSON.stringify(readback) };
  return {
    stdout: JSON.stringify({ number: 9, state: 'OPEN', mergedAt: null, baseRefName: 'develop' }),
  };
};
const target = {
  repository: 'owner/repo2',
  confirm: async () => ({ ok: true as const, headSha: 'pinned' }),
};
const run = () => mergePullRequest('C:/wt', 9, 5, 'develop', undefined, target);

beforeEach(() => {
  execCalls.length = 0;
});

describe('mergePullRequest failure classification', () => {
  test('mergePullRequest: conflict failure with command line is not held', async () => {
    script = gh('Pull Request is not mergeable', {
      headRefOid: 'pinned',
      mergeStateStatus: 'DIRTY',
    });
    const r = await run();
    expect(r).toMatchObject({ success: false, conflict: true });
    expect(r.held).toBeUndefined();
  });

  test('mergePullRequest: moved head holds', async () => {
    script = gh('boom', { headRefOid: 'moved', mergeStateStatus: 'DIRTY' });
    const r = await run();
    expect(r).toMatchObject({
      success: false,
      held: true,
      error: 'head changed after the pre-merge check',
    });
    expect(r.conflict).toBeUndefined();
  });

  test('mergePullRequest: same head and a settled non-DIRTY state keeps the original failure', async () => {
    script = gh('Required status check is expected', {
      headRefOid: 'pinned',
      mergeStateStatus: 'BLOCKED',
    });
    const r = await run();
    expect(r.success).toBe(false);
    expect(r.held).toBeUndefined();
    expect(r.conflict).toBeUndefined();
    expect(r.error).toContain('Required status check is expected');
  });

  test('mergePullRequest: unreadable re-read is held as indeterminate, not as a moved head', async () => {
    script = gh('boom', new Error('gh: timeout'));
    const r = await run();
    expect(r).toMatchObject({ success: false, held: true });
    expect(r.error).toContain('判定不能');
    expect(r.error).not.toBe('head changed after the pre-merge check');
  });

  test('mergePullRequest: UNKNOWN state is held as indeterminate', async () => {
    script = gh('boom', { headRefOid: 'pinned', mergeStateStatus: 'UNKNOWN' });
    const r = await run();
    expect(r).toMatchObject({ success: false, held: true });
    expect(r.error).toContain('判定不能');
  });
});
