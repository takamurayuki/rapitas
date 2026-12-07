/**
 * pre-pr-base-sync from its production entry (real git)
 *
 * Runs `syncBaseIntoBranch` with the production strategy wiring: real resolver,
 * importer search and `bun test`. Only the type/lint gate (needs the DB) and
 * the aux AI (external CLI) are replaced.
 */
import { afterAll, describe, expect, mock, test } from 'bun:test';
import {
  a5,
  block,
  cleanupRepos,
  edit,
  fixture,
  splitRepo,
} from './conflict-resolution/resolve-strategies.git-helpers';

mock.module('../agents/verification/verification-gate', () => ({
  runVerificationGate: async () => ({ ok: true }),
}));

const { syncBaseIntoBranch } = await import('./pre-pr-base-sync');

// Slower than the other git tests: the production wiring also spawns `bun test`.
const TIMEOUT = 60_000;

afterAll(cleanupRepos);

/** Serve the fixture's own `up` branch as origin/develop and give git an identity. */
function asOrigin(f: ReturnType<typeof fixture>): void {
  f.g('config', 'user.name', 't');
  f.g('config', 'user.email', 't@t');
  f.g('branch', 'develop', 'up');
  f.g('remote', 'add', 'origin', f.root);
}

async function sync(cwd: string) {
  const aux: string[][] = [];
  const result = await syncBaseIntoBranch({
    gitCwd: cwd,
    baseBranch: 'develop',
    taskId: 1827,
    deps: { resolveConflicts: async ({ conflicts }) => (aux.push(conflicts), false) },
  });
  return { result, aux };
}

const guard = (expected: number, side: string) =>
  `import { expect, test } from 'bun:test';\n// ${side}\ntest('guard', () => expect(1).toBe(${expected}));\n`;
const PATH = 'rapitas-backend/svc/guard.test.ts';

/** Both sides rewrote the same test; `developExpects` decides whether develop's passes. */
function bothFixed(developExpects: number) {
  const f = fixture();
  f.base({ [PATH]: guard(0, 'base') });
  f.upstream(() => f.write(PATH, guard(developExpects, 'develop')));
  f.task(() => f.write(PATH, guard(1, 'task')));
  asOrigin(f);
  return f;
}

describe('syncBaseIntoBranch with the production strategy wiring', () => {
  test(
    'takes the develop side when its test passes',
    async () => {
      const f = bothFixed(1);
      const { result, aux } = await sync(f.root);
      expect(result.status).toBe('resolved');
      expect(aux).toEqual([]);
      expect(f.read(PATH)).toContain('// develop');
      expect(f.hasMergeHead()).toBe(false);
    },
    TIMEOUT,
  );

  test(
    'returns to the task commit and stops when the develop test fails',
    async () => {
      const f = bothFixed(2);
      const origSha = f.g('rev-parse', 'HEAD');
      const { result, aux } = await sync(f.root);
      expect(result.status).toBe('conflict_unresolved');
      expect(result.conflicts).toEqual([PATH]);
      expect(aux).toEqual([]);
      expect(f.g('rev-parse', 'HEAD')).toBe(origSha);
      expect(f.hasMergeHead()).toBe(false);
      expect(f.g('status', '--porcelain')).toBe('');
    },
    TIMEOUT,
  );

  test(
    'moves the task edit into the split file',
    async () => {
      const r = splitRepo({ name: 'rapitas-backend/svc/x.ts' });
      r.task(() => r.write(r.name, edit(r.orig, ...a5)));
      asOrigin(r);
      const { result, aux } = await sync(r.root);
      expect(result.status).toBe('resolved');
      expect(aux).toEqual([]);
      expect(r.read(`${r.dir}/a.part.ts`)).toContain('a_5 = 111');
      expect(r.read(`${r.dir}/b.part.ts`)).toBe(block('b'));
    },
    TIMEOUT,
  );
});
