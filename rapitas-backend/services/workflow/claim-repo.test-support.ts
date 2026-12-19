/**
 * claim-repo.test-support
 *
 * Shared throw-away git repositories for the verify-claim integration tests.
 * Contains no tests; production code never imports it.
 *
 * Usage:
 * - Documentation claims: create ONE repository per file in `beforeAll` with
 *   `makeDocsClaimRepo()`, put a test's uncommitted files in with `add(files)`,
 *   call `reset()` in `afterEach`, and `assertPristine()` then `cleanup()` in
 *   `afterAll`. `add` refuses a path that already exists, so `reset` can only
 *   ever delete what a test added.
 * - Concurrent documentation claims (`test.concurrent`): build
 *   `createRepoPool(2, () => makeDocsClaimRepo())` in `beforeAll`, do all the
 *   repository work inside `pool.use(async (repo) => ...)` (it resets the
 *   repository on the way out), and call `pool.close()` in `afterAll`. A test's
 *   time limit includes the wait for a free repository.
 * - Empty-diff named tests: `makeNamedTestRepo()` is read-only; create it once
 *   in `beforeAll` and call its `cleanup()` in `afterAll`.
 * - Spawn cost: `await useUntrackedSpawn()` BEFORE dynamically importing the
 *   verifier. Verification commands then start without the process-table read
 *   that records a child's identity. A timed-out command cannot be stopped by
 *   identity, so use it only where the commands are small `git` / `node` runs.
 *
 * Both start on `develop`: any other initial branch makes every diff-base lookup
 * spawn more `git merge-base` processes (task 1859).
 */
import { mock } from 'bun:test';
import { execFileSync, spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  rmdirSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { observeCommand } from '../agents/verification/command-evidence';
import { makeCatalogRepo } from '../agents/verification/check-catalog/catalog-repo.fixture';

const REPO = join(import.meta.dir, '..', '..', '..');
const fromRepo = (rel: string) => readFileSync(join(REPO, rel), 'utf8');

const HEAD = "const { test } = require('node:test');\nconst a = require('node:assert');\n";
const PASSING = `${HEAD}test('a', () => a.ok(true));\ntest('b', () => a.ok(true));\n`;

/** The real scripts and config the documentation checks read. */
const REAL_DOC_FILES = [
  'scripts/docs/check-docs-style.cjs',
  'scripts/docs/check-docs-drift.cjs',
  'scripts/docs/docs-drift-repo.cjs',
  'scripts/docs/docs-drift-env.cjs',
  '.github/toolchain.json',
  '.nvmrc',
];

/** A reusable repository whose base is restored between users. */
export interface DocsClaimRepo {
  dir: string;
  /** Write uncommitted files; throws without writing when a path exists. */
  add: (files: Record<string, string>) => void;
  /** Delete every added file (and the directories that became empty). */
  reset: () => void;
  /** Throw when anything differs from the committed base. */
  assertPristine: () => void;
  cleanup: () => void;
}

/** Which documentation check scripts the repository carries. */
export type DocScripts = 'both' | 'style-only' | 'drift-only' | 'none';

function docFiles(which: DocScripts): string[] {
  const style = which === 'both' || which === 'style-only';
  const drift = which === 'both' || which === 'drift-only';
  return REAL_DOC_FILES.filter((rel) => {
    if (rel.includes('check-docs-style')) return style;
    return rel.includes('docs-drift') ? drift : true;
  });
}

/**
 * A repository with the real documentation checks and a passing `node:test`
 * file (`t/ok.test.cjs`, 2 tests) in the base. The import-graph and todo
 * scripts are left out: no claim test reads them and each costs a `node` spawn.
 *
 * @param extraBase - Further files to commit in the base / ベースに追加するファイル
 * @param opts.docScripts - Which docs check scripts exist (default both) / 置くスクリプト
 * @returns The repository handle / リポジトリ
 */
export function makeDocsClaimRepo(
  extraBase: Record<string, string> = {},
  opts: { docScripts?: DocScripts } = {},
): DocsClaimRepo {
  const catalog = makeCatalogRepo(
    {
      ...Object.fromEntries(docFiles(opts.docScripts ?? 'both').map((rel) => [rel, fromRepo(rel)])),
      'scripts/docs/docs-style-ignore.json': '{"exceptions":[]}\n',
      'scripts/docs/docs-drift-ignore.json': '{"paths":[],"illustrativeNameDocs":[]}\n',
      'scripts/docs/env-baseline.json': '{"undocumented":[]}\n',
      'package.json': '{"name":"f","private":true}\n',
      't/ok.test.cjs': PASSING,
      ...extraBase,
    },
    { withScripts: false },
  );
  const { dir } = catalog;
  let added: string[] = [];
  return {
    dir,
    add: (files) => {
      // Checked before the first write, so a refusal leaves nothing behind.
      const taken = Object.keys(files).find((rel) => existsSync(join(dir, rel)));
      if (taken !== undefined) throw new Error(`refusing to overwrite ${taken}`);
      for (const [rel, body] of Object.entries(files)) {
        added.push(rel);
        catalog.write(rel, body);
      }
    },
    reset: () => {
      for (const rel of added) {
        rmSync(join(dir, rel), { force: true });
        // Only empty directories go, so a check's stray output stays visible.
        for (let parent = dirname(rel); parent !== '.'; parent = dirname(parent)) {
          const path = join(dir, parent);
          if (!existsSync(path) || readdirSync(path).length > 0) break;
          rmdirSync(path);
        }
      }
      added = [];
    },
    assertPristine: () => {
      const left = catalog.git('status', '--porcelain', '--untracked-files=all').trim();
      if (left) throw new Error(`repository is not pristine:\n${left}`);
    },
    cleanup: catalog.cleanup,
  };
}

/**
 * Creates the empty-diff fixture (`t/ok.test.cjs` with 2 passing tests,
 * `t/bad.test.cjs` and `t/bad,ok.test.cjs` with 1 failing test each), all
 * committed so the named tests are the only thing measured.
 *
 * @returns Repository root and its cleanup / リポジトリのパスと後始末
 */
export function makeNamedTestRepo(): { root: string; cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), 'claim-named-'));
  const git = (...a: string[]) =>
    execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...a], {
      cwd: root,
      windowsHide: true,
      stdio: 'ignore',
    });
  git('init', '--quiet', '-b', 'develop');
  mkdirSync(join(root, 't'));
  writeFileSync(join(root, 'package.json'), '{"name":"f","private":true}\n');
  writeFileSync(join(root, 't', 'ok.test.cjs'), PASSING);
  writeFileSync(join(root, 't', 'bad.test.cjs'), HEAD + "test('r', () => a.ok(false));\n");
  // A failing test whose name ends in the passing one's name (task 1699 F1).
  writeFileSync(join(root, 't', 'bad,ok.test.cjs'), HEAD + "test('r', () => a.ok(false));\n");
  git('add', '.');
  git('commit', '--quiet', '-m', 'f');
  return { root, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

/**
 * Replaces `spawnQuiet` for this test file with a plain spawn that still records
 * command evidence. Identity tracking is the stop safeguard, which the claim
 * tests do not exercise (quiet-verification and process-kill have their own).
 */
export async function useUntrackedSpawn(): Promise<void> {
  const path = '../agents/verification/quiet-verification';
  // Copied before mocking: the namespace object is rewritten by mock.module.
  const real = { ...(await import(path)) };
  mock.module(path, () => ({
    ...real,
    spawnQuiet: (command: string, options: Parameters<typeof observeCommand>[1]) => {
      const child = spawn(command, options);
      observeCommand(command, options, child);
      return child;
    },
  }));
}

/** What the pool needs from a repository. */
interface Pooled {
  reset: () => void;
  assertPristine: () => void;
  cleanup: () => void;
}

/**
 * Lends each repository to one user at a time, so concurrent tests never see
 * each other's files.
 *
 * @param size - Number of repositories, at least 1 / 作るリポジトリの数
 * @param make - Builds one repository / 1個を作る関数
 * @returns `use` to borrow one and `close` to check and remove all / 貸し出しと後始末
 */
export function createRepoPool<T extends Pooled>(size: number, make: () => T) {
  const all = Array.from({ length: size }, make);
  const free = [...all];
  const waiting: Array<(repo: T) => void> = [];
  return {
    use: async <R>(run: (repo: T) => Promise<R>): Promise<R> => {
      // Nothing is awaited between seeing a free repository and taking it.
      const repo = free.pop() ?? (await new Promise<T>((resolve) => waiting.push(resolve)));
      try {
        return await run(repo);
      } finally {
        try {
          repo.reset();
        } finally {
          const next = waiting.shift();
          if (next) next(repo);
          else free.push(repo);
        }
      }
    },
    close: (): void => {
      const dirty: unknown[] = [];
      for (const repo of all) {
        try {
          repo.assertPristine();
        } catch (err) {
          dirty.push(err);
        } finally {
          repo.cleanup();
        }
      }
      if (dirty.length > 0) throw dirty[0];
    },
  };
}
