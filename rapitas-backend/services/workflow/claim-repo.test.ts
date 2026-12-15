/**
 * claim-repo.test
 *
 * The shared fixtures of the verify-claim integration tests (task 1859): a
 * reused repository must return to its base between users, or one test's files
 * would be measured by the next.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { withCommandEvidence, type CommandEvidence } from '../agents/verification/command-evidence';
import {
  createRepoPool,
  makeDocsClaimRepo,
  makeNamedTestRepo,
  useUntrackedSpawn,
  type DocsClaimRepo,
} from './claim-repo.test-support';

const gitIn = (dir: string, ...args: string[]) =>
  execFileSync('git', args, { cwd: dir, encoding: 'utf8', windowsHide: true }).trim();
const status = (dir: string) => gitIn(dir, 'status', '--porcelain', '--untracked-files=all');

let repo: DocsClaimRepo;
beforeAll(() => {
  repo = makeDocsClaimRepo({ 't/extra.test.cjs': '// extra\n' });
}, 60000);
afterEach(() => repo.reset());
afterAll(() => repo.cleanup());

describe('makeDocsClaimRepo', () => {
  test('docs repository omits the import-graph and todo scripts', () => {
    for (const rel of ['scripts/import-graph/check-import-graph.cjs', 'scripts/check-todos.cjs']) {
      expect(existsSync(join(repo.dir, rel))).toBe(false);
    }
    for (const rel of [
      'scripts/docs/check-docs-style.cjs',
      'scripts/docs/check-docs-drift.cjs',
      'scripts/docs/docs-drift-repo.cjs',
      'scripts/docs/docs-drift-env.cjs',
      't/ok.test.cjs',
      't/extra.test.cjs',
    ]) {
      expect(existsSync(join(repo.dir, rel))).toBe(true);
    }
  });

  test('adding nothing leaves the repository pristine', () => {
    repo.add({});
    repo.reset();
    expect(status(repo.dir)).toBe('');
    expect(() => repo.assertPristine()).not.toThrow();
  }, 60000);

  test('reset is safe to repeat', () => {
    repo.add({ 'docs/probe.md': '# Probe\n' });
    repo.reset();
    expect(() => repo.reset()).not.toThrow();
    expect(status(repo.dir)).toBe('');
  }, 60000);

  test('reset removes every added file', () => {
    repo.add({ 'docs/deep/er/probe.md': '# Probe\n', 'src/c.js': 'module.exports = 1;\n' });
    expect(status(repo.dir)).toContain('docs/deep/er/probe.md');
    repo.reset();
    expect(status(repo.dir)).toBe('');
    expect(existsSync(join(repo.dir, 'docs'))).toBe(false);
    expect(existsSync(join(repo.dir, 'src'))).toBe(false);
    expect(existsSync(join(repo.dir, 't/ok.test.cjs'))).toBe(true);
  }, 60000);

  test('add refuses to overwrite a base file', () => {
    const before = readFileSync(join(repo.dir, 'package.json'), 'utf8');
    expect(() => repo.add({ 'docs/new.md': '# New\n', 'package.json': '{}\n' })).toThrow(
      'package.json',
    );
    expect(readFileSync(join(repo.dir, 'package.json'), 'utf8')).toBe(before);
    expect(existsSync(join(repo.dir, 'docs/new.md'))).toBe(false);
  });

  test('assertPristine reports leftovers', () => {
    const stray = join(repo.dir, 'stray.log');
    writeFileSync(stray, 'left behind\n');
    try {
      repo.reset();
      expect(() => repo.assertPristine()).toThrow('stray.log');
    } finally {
      rmSync(stray, { force: true });
    }
  }, 60000);
});

describe('initial branch', () => {
  test('both fixtures start on develop', () => {
    const named = makeNamedTestRepo();
    try {
      expect(gitIn(named.root, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('develop');
      expect(gitIn(repo.dir, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('develop');
      expect(status(named.root)).toBe('');
    } finally {
      named.cleanup();
    }
  }, 60000);
});

describe('useUntrackedSpawn', () => {
  test('swaps only the spawner and keeps the command evidence', async () => {
    const path = '../agents/verification/quiet-verification';
    const real = { ...(await import(path)) };
    await useUntrackedSpawn();
    const swapped = await import(path);
    expect(swapped.spawnQuiet).not.toBe(real.spawnQuiet);
    expect(swapped.runProjectChecks).toBe(real.runProjectChecks);

    const records: CommandEvidence[] = [];
    await withCommandEvidence(records, () => {
      const child = swapped.spawnQuiet('git --version', { cwd: repo.dir, shell: true });
      return new Promise<void>((resolve) => child.once('close', () => resolve()));
    });
    expect(records).toMatchObject([{ command: 'git --version', status: 'exited', exitCode: 0 }]);
  }, 60000);
});

describe('createRepoPool', () => {
  /** In-memory stand-ins: the pool only needs the lifecycle calls. */
  const fakes = () => {
    let next = 0;
    const log: string[] = [];
    const make = () => {
      const dir = `repo-${next++}`;
      return {
        dir,
        reset: () => void log.push(`reset ${dir}`),
        assertPristine: () => void log.push(`check ${dir}`),
        cleanup: () => void log.push(`cleanup ${dir}`),
      };
    };
    return { log, make };
  };
  const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

  test('the pool never lends more than its size', async () => {
    const pool = createRepoPool(2, fakes().make);
    let active = 0;
    let peak = 0;
    const done: number[] = [];
    await Promise.all(
      [1, 2, 3].map((n) =>
        pool.use(async () => {
          peak = Math.max(peak, ++active);
          await tick();
          active--;
          done.push(n);
        }),
      ),
    );
    expect(peak).toBe(2);
    expect(done.sort()).toEqual([1, 2, 3]);
  });

  test('concurrent users get different repositories', async () => {
    const pool = createRepoPool(2, fakes().make);
    const take = () =>
      pool.use(async (r) => {
        await tick();
        return r.dir;
      });
    expect(new Set(await Promise.all([take(), take()])).size).toBe(2);
  });

  test('a failing user still returns a clean repository', async () => {
    const { log, make } = fakes();
    const pool = createRepoPool(1, make);
    const failing = pool.use(async () => {
      throw new Error('boom');
    });
    const waiting = pool.use(async (r) => [r.dir, ...log]);
    await expect(failing).rejects.toThrow('boom');
    expect(await waiting).toEqual(['repo-0', 'reset repo-0']);
  });

  test('close checks and removes every repository, even after a dirty one', () => {
    const { log, make } = fakes();
    const pool = createRepoPool(2, () => {
      const r = make();
      if (r.dir !== 'repo-0') return r;
      return {
        ...r,
        assertPristine: () => {
          throw new Error('dirty repo-0');
        },
      };
    });
    expect(() => pool.close()).toThrow('dirty repo-0');
    expect(log).toEqual(['cleanup repo-0', 'check repo-1', 'cleanup repo-1']);
  });
});
