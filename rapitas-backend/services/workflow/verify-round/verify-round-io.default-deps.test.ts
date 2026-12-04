/**
 * verify-round-io.default-deps.test
 *
 * Task 1583 F4, end to end through the production collaborators: when the
 * real hash fetch fails (no worktree, a failed strict diff, an unreadable
 * hash), the stored round has `fileHashes: null`, the next round's context
 * does not narrow to "no files", and the next round's new findings are
 * unattributed, never late. DB and git are stubbed; the chain
 * defaultVerifyRoundDeps → computeChangedFileHashes → getDiff(strict) is real.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test';

mock.module('../../../config/logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }),
}));
let session: { worktreePath: string | null } | null = { worktreePath: '/wt' };
mock.module('../../../config/database', () => ({
  prisma: {
    agentSession: { findFirst: async () => session },
    task: {
      findUnique: async () => ({ acceptanceCriteria: JSON.stringify(['a']), description: null }),
    },
  },
}));
const actualResolver = await import('../../task/task-resolver');
mock.module('../../task/task-resolver', () => ({
  ...actualResolver,
  resolvePreferredBaseBranch: async () => 'develop',
}));
let diffImpl: (...a: unknown[]) => Promise<unknown[]> = async () => [];
const diffCalls: unknown[][] = [];
const actualDiff = await import('../../agents/orchestrator/git-operations/core/diff-structured');
mock.module('../../agents/orchestrator/git-operations/core/diff-structured', () => ({
  ...actualDiff,
  getDiff: (...a: unknown[]) => {
    diffCalls.push(a);
    return diffImpl(...a);
  },
}));
let hashImpl: (args: string[]) => Promise<string> = async () => 'h1';
const actualGit = await import('../../github/git-exec');
mock.module('../../github/git-exec', () => ({
  ...actualGit,
  runGitCommand: (args: string[]) => hashImpl(args),
}));

const { defaultVerifyRoundDeps, recordVerifyRound } = await import('./verify-round-io');
const { buildVerifyRoundContext } = await import('./verify-round-context');
import type { VerifyRoundDeps, VerifyRoundRecord } from './verify-round-io';

const md = (rows: string) =>
  `## 場面の表\n| 場面ID | 対象ファイル | 判定 | 根拠 |\n| --- | --- | --- | --- |\n${rows}\n`;

function withMemoryRounds(): { deps: VerifyRoundDeps; rounds: VerifyRoundRecord[] } {
  const rounds: VerifyRoundRecord[] = [];
  const real = defaultVerifyRoundDeps();
  return {
    rounds,
    deps: {
      ...real,
      loadRounds: async () => [...rounds].reverse(),
      appendRound: async (_t, r) => {
        rounds.push(r);
      },
      previousRoundSection: async () => '',
      loadSelfCheck: async () => null,
    },
  };
}

beforeEach(() => {
  session = { worktreePath: '/wt' };
  diffImpl = async () => [{ filename: 'src/a.ts', status: 'modified', additions: 1, deletions: 0 }];
  hashImpl = async () => 'h1';
  diffCalls.length = 0;
});

describe('production hash fetch failures are unknown (F4)', () => {
  test('success: real hashes, getDiff called in strict mode', async () => {
    expect(await defaultVerifyRoundDeps().changedFileHashes(1)).toEqual({ 'src/a.ts': 'h1' });
    expect(diffCalls[0]![3]).toEqual({ strict: true });
  });

  test.each([
    ['no worktree session', () => (session = null)],
    [
      'a failed strict diff',
      () => (diffImpl = async () => Promise.reject(new Error('getDiff(strict): x'))),
    ],
    ['an unreadable hash', () => (hashImpl = async () => Promise.reject(new Error('git')))],
    ['an empty hash', () => (hashImpl = async () => '')],
  ] as const)('%s → changedFileHashes rejects', async (_l, arrange) => {
    arrange();
    await expect(defaultVerifyRoundDeps().changedFileHashes(1)).rejects.toThrow();
  });

  test('two failing rounds in a row: stored null, scope not narrowed, nothing counted late', async () => {
    hashImpl = async () => Promise.reject(new Error('git'));
    const { deps, rounds } = withMemoryRounds();
    await recordVerifyRound(1, md('| AC1-main | src/a.ts | ❌ | x |'), deps);
    expect(rounds[0]!.fileHashes).toBeNull();

    const ctx = await buildVerifyRoundContext(1, 'ja', deps);
    expect(ctx).toContain('取得できなかった');
    expect(ctx).not.toContain('### 前回から変わったファイル\n\n- なし');

    const second = await recordVerifyRound(
      1,
      md('| AC1-main | src/a.ts | ❌ | x |\n| AC1-boundary | src/a.ts | ❌ | y |'),
      deps,
    );
    expect(second!.fileHashes).toBeNull();
    expect(second!.lateCount).toBe(0);
    expect(second!.findings.find((f) => f.id === 'AC1-boundary')!.class).toBe('unattributed');
  });
});
