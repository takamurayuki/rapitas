/**
 * publish guard × real base sync (task 1862): conflicts the aux CLI could not
 * resolve withhold publication, while a conflict-free merge still proceeds even
 * when that CLI is unavailable.
 */
import { beforeEach, expect, mock, test } from 'bun:test';

const silent = { info() {}, warn() {}, error() {}, debug() {} };
mock.module('../../config/logger', () => ({ createLogger: () => silent, logger: silent }));

const HEAD = 'a'.repeat(40);
let mergeOutcome: 'conflict' | 'clean' | 'broken' = 'conflict';
let gitCalls: string[] = [];
const runGitCommand = async (args: string[]) => {
  const cmd = args.join(' ');
  gitCalls.push(cmd);
  if (cmd.startsWith('merge origin/')) {
    if (mergeOutcome !== 'clean') throw new Error('merge stopped');
    return 'Already up to date.';
  }
  if (cmd === 'diff --name-only --diff-filter=U') {
    return mergeOutcome === 'conflict' ? 'src/a.ts\nsrc/b.ts' : '';
  }
  return '';
};
const gitExec = await import('../../services/github/git-exec');
mock.module('../../services/github/git-exec', () => ({ ...gitExec, runGitCommand }));

const resolver = mock(async (): Promise<boolean> => {
  throw Object.assign(new Error('Claude CLI timed out after 120000ms'), {
    name: 'ClaudeCliUnavailableError',
  });
});
mock.module('../../services/workflow/pre-pr-base-sync-aux-cli', () => ({
  resolveConflictsWithAuxCli: resolver,
}));
mock.module('../../services/workflow/conflict-resolution/resolve-default-dep', () => ({
  resolveByStrategyDefault: async () => ({ status: 'not_applicable' }),
  strategyStopDetail: () => null,
}));
mock.module('./workflow-auto-commit-presave', () => ({
  readHeadRevision: async () => HEAD,
  listWorkingTreeChanges: async () => [],
}));
mock.module('../../services/agents/verification/verification-gate', () => ({
  runVerificationGate: async () => ({ ok: true, verdict: 'pass', result: null }),
}));
const notified: string[] = [];
mock.module('../../services/workflow/auto-merge-notify', () => ({
  notify: async (n: { message: string }) => {
    notified.push(n.message);
  },
}));

const { syncAndReverifyBeforePublish } = await import('./workflow-auto-commit-publish-guard');
const run = () =>
  syncAndReverifyBeforePublish({
    taskId: 1654,
    gitCwd: '/nonexistent/t1862',
    baseBranch: 'develop',
    verifiedRevision: HEAD,
    verdict: 'pass',
  });

beforeEach(() => {
  mergeOutcome = 'conflict';
  gitCalls = [];
  notified.length = 0;
  resolver.mockClear();
});

test('aux CLI timeout with conflicts withholds publication', async () => {
  const r = await run();

  expect(r.ok).toBe(false);
  expect(r.verdict).toBe('fail');
  expect(r.baseSync.status).toBe('conflict_unresolved');
  expect(r.baseSync.detail).toContain('Claude CLI timed out');
  expect(r.baseSync.conflictRecord?.files.map((f) => f.path)).toEqual(['src/a.ts', 'src/b.ts']);
  expect(r.error).toContain('マージ競合');
  expect(notified[0]).toContain('src/a.ts, src/b.ts');
  expect(gitCalls).toContain('merge --abort');
});

test('a clean merge proceeds to publish', async () => {
  mergeOutcome = 'clean';

  const r = await run();

  expect(r.ok).toBe(true);
  expect(r.baseSync.status).toBe('clean');
  expect(notified).toEqual([]);
});

test('an unavailable aux CLI without conflicts stays fail-open', async () => {
  mergeOutcome = 'broken';

  const r = await run();

  expect(r.ok).toBe(true);
  expect(r.baseSync.status).toBe('skipped');
  expect(resolver).not.toHaveBeenCalled();
});
