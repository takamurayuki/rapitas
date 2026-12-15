/**
 * conflict-reentry probe tests
 *
 * probeBranchConflicts against real temp repositories, plus the failure shapes
 * that need an injected runner.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { probeBranchConflicts, type ProbeRun } from './conflict-reentry-probe';
import { cleanupRepos, fixture, T } from './resolve-strategies.git-helpers';

/** `work` and `develop` both edit every path, and `origin` is the repo itself. */
function conflictRepo(paths: string[]) {
  const f = fixture();
  const all = (body: string) => Object.fromEntries(paths.map((p) => [p, body]));
  const writeAll = (body: string) => paths.forEach((p) => f.write(p, body));
  f.base(all('0\n'));
  f.upstream(() => writeAll('1\n'));
  f.task(() => writeAll('2\n'));
  f.g('branch', 'develop', 'up');
  f.g('remote', 'add', 'origin', f.root);
  return f;
}

const OID = 'a'.repeat(40);
/** Fetch succeeds; merge-tree answers with the given result. */
const answering =
  (code: number | null, stdout: string): ProbeRun =>
  async (args) =>
    args[0] === 'fetch' ? { code: 0, stdout: '' } : { code, stdout };

afterAll(cleanupRepos);

describe('probeBranchConflicts', () => {
  test(
    'reports conflicts without touching the worktree, and clean once merged',
    async () => {
      const f = conflictRepo(['a.ts']);
      f.write('untracked.txt', 'keep\n');
      const before = [f.g('rev-parse', 'HEAD'), f.g('status', '--porcelain')];

      expect(await probeBranchConflicts(f.root, 'develop')).toEqual({
        status: 'conflicted',
        files: ['a.ts'],
      });
      expect([f.g('rev-parse', 'HEAD'), f.g('status', '--porcelain')]).toEqual(before);
      expect(f.hasMergeHead()).toBe(false);

      f.merge();
      f.write('a.ts', '3\n');
      f.g('add', '-A');
      f.g('commit', '-q', '--no-edit');
      expect(await probeBranchConflicts(f.root, 'develop')).toEqual({ status: 'clean' });
    },
    T,
  );

  test(
    'sees a base commit that arrived after the stop (fetches first)',
    async () => {
      const f = conflictRepo(['a.ts', 'b.ts']);
      // origin/develop is rewound: only a fetch can show the current base.
      f.g('update-ref', 'refs/remotes/origin/develop', 'HEAD~1');

      const result = await probeBranchConflicts(f.root, 'develop');

      expect(result).toEqual({ status: 'conflicted', files: ['a.ts', 'b.ts'] });
    },
    T,
  );

  test(
    'reports non-ASCII conflicted paths verbatim',
    async () => {
      const paths = ['docs/競合 の メモ.md', 'src/ＡＢＣ file.ts'];
      const f = conflictRepo(paths);

      const result = await probeBranchConflicts(f.root, 'develop');

      expect(result.status).toBe('conflicted');
      expect(result.status === 'conflicted' && [...result.files].sort()).toEqual([...paths].sort());
    },
    T,
  );

  test('classifies by exit code only', async () => {
    const localized = `${OID}\0a.ts\0`;
    expect(await probeBranchConflicts('/wt', 'develop', answering(1, localized))).toEqual({
      status: 'conflicted',
      files: ['a.ts'],
    });
    expect(await probeBranchConflicts('/wt', 'develop', answering(0, `${OID}\0`))).toEqual({
      status: 'clean',
    });
  });

  test(
    'probe failures are unverifiable',
    async () => {
      const f = conflictRepo(['a.ts']);
      const noBranch = await probeBranchConflicts(f.root, 'no-such-branch');
      expect(noBranch.status).toBe('unverifiable');
      const cases: ProbeRun[] = [
        answering(null, ''), // timed out
        answering(129, 'usage: git merge-tree'), // git without --write-tree
        answering(1, `${OID}\0`), // "conflicts" with no path
        answering(1, 'error: something'),
        answering(0, ''),
        async () => ({ code: 128, stdout: '' }), // fetch failed
        async () => {
          throw new Error('spawn ENOENT');
        },
      ];
      for (const run of cases) {
        expect((await probeBranchConflicts('/wt', 'develop', run)).status).toBe('unverifiable');
      }
    },
    T,
  );

  test('rejects an option-like base branch', async () => {
    const calls: string[][] = [];
    const spy: ProbeRun = async (args) => {
      calls.push(args);
      return { code: 0, stdout: `${OID}\0` };
    };
    for (const base of ['', '--upload-pack=x', '-q']) {
      expect((await probeBranchConflicts('/wt', base, spy)).status).toBe('unverifiable');
    }
    expect(calls).toEqual([]);
  });
});
