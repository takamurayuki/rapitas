/**
 * resolve-strategies (real git) — type (a)
 *
 * develop split or moved a file the task edited: the task's hunks follow the
 * code, and the shapes that cannot be placed stop with the tree untouched.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { existsSync } from 'fs';
import { join } from 'path';
import { resolveByStrategy } from './resolve-strategies';
import { classifyConflicts, collectConflictFacts } from './classify';
import {
  T,
  a5,
  block,
  c15,
  cleanupRepos,
  edit,
  fixture,
  runGit,
  splitRepo,
} from './resolve-strategies.git-helpers';

afterAll(cleanupRepos);

describe('type (a): develop moved or split a file the task edited', () => {
  test(
    'moves each hunk into the part that holds its code and keeps develop split',
    async () => {
      const r = splitRepo();
      r.task(() => r.write(r.name, edit(edit(r.orig, ...a5), ...c15)));
      const origSha = r.g('rev-parse', 'HEAD');
      r.merge();
      const seen: string[][] = [];
      const res = await resolveByStrategy({
        cwd: r.root,
        runGit,
        verify: async (f) => (seen.push(f), true),
      });
      expect(res.status).toBe('resolved');
      expect(res.status === 'resolved' && res.strategy).toBe('moved_or_split');
      expect(r.read(`${r.dir}/a.part.ts`)).toContain('a_5 = 111');
      expect(r.read(`${r.dir}/c.part.ts`)).toContain('c_15 = 222');
      expect(r.read(`${r.dir}/b.part.ts`)).toBe(block('b'));
      expect(existsSync(join(r.root, r.name))).toBe(false);
      expect(r.hasMergeHead()).toBe(false);
      expect(r.g('rev-list', '--parents', '-n', '1', 'HEAD').split(' ')).toHaveLength(3);
      expect(r.g('rev-parse', 'HEAD^1')).toBe(origSha);
      expect(seen[0]).toContain(`${r.dir}/a.part.ts`);
      expect(seen[0]).not.toContain(r.name); // the deleted file is not handed to the verifier
    },
    T,
  );

  test(
    'moves a single hunk into the one matching part',
    async () => {
      const r = splitRepo();
      r.task(() => r.write(r.name, edit(r.orig, ...c15)));
      r.merge();
      const res = await resolveByStrategy({ cwd: r.root, runGit, verify: async () => true });
      expect(res.status).toBe('resolved');
      expect(r.read(`${r.dir}/c.part.ts`)).toContain('c_15 = 222');
      expect(r.read(`${r.dir}/a.part.ts`)).toBe(block('a'));
    },
    T,
  );

  test(
    'agrees with classify on a move conflict',
    async () => {
      const r = splitRepo();
      r.task(() => r.write(r.name, edit(r.orig, ...a5)));
      const facts = await collectConflictFacts({
        gitCwd: r.root,
        baseBranch: 'develop',
        paths: [r.name],
        runGit,
      });
      expect(classifyConflicts('develop', facts)?.files).toEqual([
        { path: r.name, type: 'moved_or_split' },
      ]);
      r.merge();
      expect(
        (await resolveByStrategy({ cwd: r.root, runGit, verify: async () => true })).status,
      ).toBe('resolved');
    },
    T,
  );

  test(
    'handles non-ASCII paths in a split',
    async () => {
      const r = splitRepo({ name: 'svc/日本語.ts' });
      r.task(() => r.write(r.name, edit(r.orig, ...a5)));
      r.merge();
      const res = await resolveByStrategy({ cwd: r.root, runGit, verify: async () => true });
      expect(res.status).toBe('resolved');
      expect(r.read('svc/日本語/a.part.ts')).toContain('a_5 = 111');
    },
    T,
  );

  test(
    'preserves CRLF line endings when relocating hunks',
    async () => {
      const r = splitRepo({ crlf: true });
      r.task(() => r.write(r.name, edit(r.orig.replace(/\n/g, '\r\n'), a5[0], a5[1])));
      r.merge();
      const res = await resolveByStrategy({ cwd: r.root, runGit, verify: async () => true });
      expect(res.status).toBe('resolved');
      const out = r.read(`${r.dir}/a.part.ts`);
      expect(out).toContain('a_5 = 111;\r\n');
      expect(out.replace(/\r\n/g, '')).not.toContain('\n');
    },
    T,
  );

  test(
    'normalizes path separators when matching candidates',
    async () => {
      const r = splitRepo({ dir: 'svc/assistant/deep' });
      r.task(() => r.write(r.name, edit(r.orig, ...a5)));
      r.merge();
      const res = await resolveByStrategy({ cwd: r.root, runGit, verify: async () => true });
      expect(res.status).toBe('resolved');
      expect(r.read('svc/assistant/deep/a.part.ts')).toContain('a_5 = 111');
    },
    T,
  );

  test(
    'moves the task edit to the rename target when the base only renamed the file',
    async () => {
      const f = fixture();
      const orig = block('a', 40);
      f.base({ 'svc/old.ts': orig });
      f.upstream(() => f.g('mv', 'svc/old.ts', 'svc/new.ts'));
      f.task(() => f.write('svc/old.ts', edit(orig, ...a5)));
      f.merge('-c', 'merge.renames=false'); // forces the conflict to be reported at the old path
      const res = await resolveByStrategy({ cwd: f.root, runGit, verify: async () => true });
      expect(res.status).toBe('resolved');
      expect(f.read('svc/new.ts')).toContain('a_5 = 111');
      expect(existsSync(join(f.root, 'svc/old.ts'))).toBe(false);
    },
    T,
  );

  test(
    'leaves the tree untouched when a hunk pre-image is not found',
    async () => {
      // develop also rewrote the very line the task edits, so the task's context is gone
      const r = splitRepo({ partA: block('a').replace('a_5 = 0', 'a_5 = 7') });
      r.task(() => r.write(r.name, edit(r.orig, ...a5)));
      r.merge();
      const before = r.g('rev-parse', 'HEAD');
      const res = await resolveByStrategy({ cwd: r.root, runGit, verify: async () => true });
      expect(res.status).toBe('not_applicable');
      expect(r.g('rev-parse', 'HEAD')).toBe(before);
      expect(r.hasMergeHead()).toBe(true);
      expect(r.read(`${r.dir}/a.part.ts`)).toContain('a_5 = 7');
      expect(r.g('diff', '--name-only', '--diff-filter=U')).toBe(r.name);
    },
    T,
  );

  test(
    'refuses to guess when a hunk pre-image matches several parts',
    async () => {
      const same = block('s');
      const f = fixture();
      f.base({ 'svc/x.ts': same + same + same });
      f.upstream(() => {
        f.g('rm', '-q', 'svc/x.ts');
        for (const n of ['p1', 'p2']) f.write(`svc/x/${n}.ts`, same);
      });
      f.task(() => f.write('svc/x.ts', edit(same + same + same, 's_5 = 0', 's_5 = 9')));
      f.merge();
      const before = f.g('rev-parse', 'HEAD');
      const res = await resolveByStrategy({ cwd: f.root, runGit, verify: async () => true });
      expect(res.status).toBe('not_applicable');
      expect(f.g('rev-parse', 'HEAD')).toBe(before);
      expect(f.hasMergeHead()).toBe(true);
      expect(f.read('svc/x/p1.ts')).toBe(same);
      // the stop is recorded with the conflicted file and a type (other is allowed)
      const facts = await collectConflictFacts({
        gitCwd: f.root,
        baseBranch: 'develop',
        paths: ['svc/x.ts'],
        runGit,
      });
      const rec = classifyConflicts('develop', facts);
      expect(rec?.files.map((x) => x.path)).toEqual(['svc/x.ts']);
      expect(['moved_or_split', 'other']).toContain(rec?.files[0].type ?? 'not recorded');
    },
    T,
  );

  test(
    'does not resolve when a list file is among the conflicts',
    async () => {
      const r = splitRepo();
      // list file conflicts too: both sides append to it
      r.g('checkout', '-q', 'up');
      r.write('scripts/ci-gate-tests.txt', 'a\nup\n');
      r.g('add', '-A');
      r.g('commit', '-q', '-m', 'list up');
      r.g('update-ref', 'refs/remotes/origin/develop', 'HEAD');
      r.g('checkout', '-q', 'work');
      r.task(() => {
        r.write(r.name, edit(r.orig, ...a5));
        r.write('scripts/ci-gate-tests.txt', 'a\ntask\n');
      });
      r.merge();
      const res = await resolveByStrategy({ cwd: r.root, runGit, verify: async () => true });
      expect(res.status).toBe('not_applicable');
      expect(r.hasMergeHead()).toBe(true);
    },
    T,
  );
});
