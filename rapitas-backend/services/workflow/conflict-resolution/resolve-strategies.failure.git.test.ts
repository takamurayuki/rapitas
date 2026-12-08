/**
 * resolve-strategies (real git) — failures of the rollback and of the reads
 *
 * A rollback is reported only when the tree is confirmed restored, and an
 * unreadable fact or candidate leaves the merge exactly as it was.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { readFileSync } from 'fs';
import { resolveByStrategy, type StrategyGit } from './resolve-strategies';
import {
  T,
  a5,
  block,
  cleanupRepos,
  edit,
  fixture,
  runGit,
  splitRepo,
} from './resolve-strategies.git-helpers';

afterAll(cleanupRepos);

/** Real git, except that the commands matched by `fail` throw. */
const failing =
  (fail: (args: string[]) => boolean): StrategyGit =>
  async (args, cwd, o) => {
    if (fail(args)) throw new Error(`injected: git ${args.join(' ')}`);
    return runGit(args, cwd, o);
  };

/** A stopped type (b) merge: both sides edited the same test line. */
function conflicted() {
  const f = fixture();
  const body = block('t', 30);
  f.base({ 'a.test.ts': body });
  f.upstream(() => f.write('a.test.ts', edit(body, 't_5 = 0', 't_5 = 1')));
  f.task(() => f.write('a.test.ts', edit(body, 't_5 = 0', 't_5 = 2')));
  const origSha = f.g('rev-parse', 'HEAD');
  f.merge();
  return { f, origSha };
}

describe('rollback result', () => {
  test(
    'recovers via merge --abort when reset fails once',
    async () => {
      const { f, origSha } = conflicted();
      let resets = 0;
      const res = await resolveByStrategy({
        cwd: f.root,
        runGit: failing((a) => a[0] === 'reset' && ++resets === 1),
        verify: async () => false,
      });
      expect(res.status).toBe('rolled_back');
      expect(f.g('rev-parse', 'HEAD')).toBe(origSha);
      expect(f.hasMergeHead()).toBe(false);
      expect(f.g('status', '--porcelain')).toBe('');
    },
    T,
  );

  test(
    'reports rollback_failed when reset and abort both fail',
    async () => {
      const { f } = conflicted();
      const res = await resolveByStrategy({
        cwd: f.root,
        runGit: failing((a) => a[0] === 'reset' || a.includes('--abort')),
        verify: async () => false,
      });
      expect(res.status).toBe('rollback_failed');
      // the label matches reality: the unverified merge is still there
      expect(f.hasMergeHead()).toBe(true);
      expect(f.g('status', '--porcelain')).not.toBe('');
    },
    T,
  );

  test(
    'reports rollback_failed when the restored state cannot be confirmed',
    async () => {
      const { f } = conflicted();
      const res = await resolveByStrategy({
        cwd: f.root,
        runGit: failing((a) => a[0] === 'status'),
        verify: async () => false,
      });
      expect(res.status).toBe('rollback_failed');
    },
    T,
  );
});

describe('unreadable inputs', () => {
  test(
    'leaves the tree untouched when facts cannot be read',
    async () => {
      const { f, origSha } = conflicted();
      const before = readFileSync(`${f.root}/a.test.ts`, 'utf8');
      const res = await resolveByStrategy({
        cwd: f.root,
        runGit: failing((a) => a.includes('--name-status')),
        verify: async () => true,
      });
      expect(res.status).toBe('not_applicable');
      expect(f.g('rev-parse', 'HEAD')).toBe(origSha);
      expect(f.hasMergeHead()).toBe(true);
      expect(f.read('a.test.ts')).toBe(before);
      expect(f.g('diff', '--name-only', '--diff-filter=U')).toBe('a.test.ts');
    },
    T,
  );

  test(
    'leaves the tree untouched when a candidate cannot be read',
    async () => {
      const r = splitRepo();
      r.task(() => r.write(r.name, edit(r.orig, ...a5)));
      r.merge();
      const index = r.g('ls-files', '-s');
      const res = await resolveByStrategy({
        cwd: r.root,
        runGit,
        verify: async () => true,
        readText: () => {
          throw new Error('EACCES');
        },
      });
      expect(res.status).toBe('not_applicable');
      expect(r.g('ls-files', '-s')).toBe(index);
      expect(r.hasMergeHead()).toBe(true);
    },
    T,
  );
});
