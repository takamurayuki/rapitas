/**
 * resolve-strategies (real git) — type (b) and rollback
 *
 * Both sides fixed the same test, plus the rollback to the held SHA and the
 * guard rails that decline to touch the tree.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { existsSync } from 'fs';
import { join } from 'path';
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

describe('type (b): both sides fixed the same test', () => {
  const setup = (path = 'svc/keyring-guard.test.ts') => {
    const f = fixture();
    const body = block('t', 30);
    f.base({ [path]: body });
    f.upstream(() => f.write(path, edit(body, 't_5 = 0', 't_5 = 1 /* develop */')));
    f.task(() => f.write(path, edit(body, 't_5 = 0', 't_5 = 2 /* task */')));
    f.merge();
    return { f, path };
  };

  test(
    'takes the develop side and continues when verification passes',
    async () => {
      const { f, path } = setup();
      const res = await resolveByStrategy({ cwd: f.root, runGit, verify: async () => true });
      expect(res.status).toBe('resolved');
      expect(res.status === 'resolved' && res.strategy).toBe('both_modified');
      expect(f.read(path)).toContain('/* develop */');
      expect(f.read(path)).not.toContain('/* task */');
      expect(f.hasMergeHead()).toBe(false);
    },
    T,
  );

  test(
    'rolls back to the original sha when verification fails',
    async () => {
      const { f, path } = setup();
      // merge already stopped; HEAD is still the task commit
      const origSha = f.g('rev-parse', 'HEAD');
      const res = await resolveByStrategy({ cwd: f.root, runGit, verify: async () => false });
      expect(res.status).toBe('rolled_back');
      expect(f.g('rev-parse', 'HEAD')).toBe(origSha);
      expect(f.hasMergeHead()).toBe(false);
      expect(f.g('status', '--porcelain')).toBe('');
      expect(f.read(path)).toContain('/* task */');
    },
    T,
  );

  test(
    'rolls back when verification throws',
    async () => {
      const { f } = setup();
      const origSha = f.g('rev-parse', 'HEAD');
      const res = await resolveByStrategy({
        cwd: f.root,
        runGit,
        verify: async () => {
          throw new Error('boom');
        },
      });
      expect(res.status).toBe('rolled_back');
      expect(f.g('rev-parse', 'HEAD')).toBe(origSha);
      expect(f.g('status', '--porcelain')).toBe('');
    },
    T,
  );

  test(
    'does not apply the develop side to non-test files',
    async () => {
      const { f, path } = setup('svc/keyring-guard.ts');
      const res = await resolveByStrategy({ cwd: f.root, runGit, verify: async () => true });
      expect(res.status).toBe('not_applicable');
      expect(f.hasMergeHead()).toBe(true);
      expect(f.read(path)).toContain('<<<<<<<');
    },
    T,
  );
});

describe('rollback and guard rails', () => {
  test(
    'rolls back to the original sha when verification fails (type a)',
    async () => {
      const r = splitRepo();
      r.task(() => r.write(r.name, edit(r.orig, ...a5)));
      const origSha = r.g('rev-parse', 'HEAD');
      r.merge();
      const res = await resolveByStrategy({ cwd: r.root, runGit, verify: async () => false });
      expect(res.status).toBe('rolled_back');
      expect(r.g('rev-parse', 'HEAD')).toBe(origSha);
      expect(r.hasMergeHead()).toBe(false);
      expect(r.g('status', '--porcelain')).toBe('');
      expect(r.read(r.name)).toBe(edit(r.orig, ...a5));
      expect(existsSync(join(r.root, `${r.dir}/a.part.ts`))).toBe(false);
    },
    T,
  );

  test(
    'rolls back when applying fails midway',
    async () => {
      const r = splitRepo();
      r.task(() => r.write(r.name, edit(r.orig, ...a5)));
      const origSha = r.g('rev-parse', 'HEAD');
      r.merge();
      const failingRm: StrategyGit = async (args, cwd, o) => {
        if (args[0] === 'rm') throw new Error('rm failed');
        return runGit(args, cwd, o);
      };
      const res = await resolveByStrategy({
        cwd: r.root,
        runGit: failingRm,
        verify: async () => true,
      });
      expect(res.status).toBe('rolled_back');
      expect(r.g('rev-parse', 'HEAD')).toBe(origSha);
      expect(r.hasMergeHead()).toBe(false);
      expect(r.g('status', '--porcelain')).toBe('');
    },
    T,
  );

  test.each([
    ['resolves', true, 'resolved'],
    ['rolls back', false, 'rolled_back'],
  ])(
    '%s cleanly in an autocrlf=true checkout',
    async (_name, passes, status) => {
      const r = splitRepo({ autocrlf: true });
      r.task(() => r.write(r.name, edit(r.orig, ...a5)));
      const origSha = r.g('rev-parse', 'HEAD');
      r.merge();
      const res = await resolveByStrategy({ cwd: r.root, runGit, verify: async () => passes });
      expect(res.status).toBe(status as typeof res.status);
      expect(r.g('status', '--porcelain')).toBe('');
      expect(r.hasMergeHead()).toBe(false);
      expect(r.g('rev-parse', passes ? 'HEAD^1' : 'HEAD')).toBe(origSha);
      // the committed blob stays LF
      const blob = r.g('show', `HEAD:${passes ? `${r.dir}/a.part.ts` : r.name}`);
      expect(blob).toContain('a_5 = 111;');
      expect(blob).not.toContain('\r');
    },
    T,
  );

  test(
    'returns not_applicable without MERGE_HEAD',
    async () => {
      const r = splitRepo();
      r.task(() => r.write(r.name, edit(r.orig, ...a5)));
      const res = await resolveByStrategy({ cwd: r.root, runGit, verify: async () => true });
      expect(res.status).toBe('not_applicable');
    },
    T,
  );

  test(
    'returns not_applicable when there are no conflicts',
    async () => {
      const f = fixture();
      f.base({ 'a.txt': 'a\n' });
      f.upstream(() => f.write('b.txt', 'b\n'));
      f.task(() => f.write('c.txt', 'c\n'));
      f.g('merge', '--no-commit', '--no-ff', 'origin/develop');
      expect(f.hasMergeHead()).toBe(true);
      const res = await resolveByStrategy({ cwd: f.root, runGit, verify: async () => true });
      expect(res.status).toBe('not_applicable');
      expect(f.hasMergeHead()).toBe(true);
    },
    T,
  );

  test(
    'declines when the worktree has unstaged edits that reset would lose',
    async () => {
      const r = splitRepo();
      r.task(() => {
        r.write(r.name, edit(r.orig, ...a5));
        r.write('notes.txt', 'n\n');
      });
      r.merge();
      r.write('notes.txt', 'edited after merge\n');
      const res = await resolveByStrategy({ cwd: r.root, runGit, verify: async () => true });
      expect(res.status).toBe('not_applicable');
      expect(r.read('notes.txt')).toBe('edited after merge\n');
    },
    T,
  );
});
