/**
 * project-worktree-prepare.test
 *
 * A generated project's worktree must start with the root's lockfile and with
 * the harness folders hidden from git (task 1983, 2026-12-18). Every case runs
 * a real git repository in a temp directory and, where it can, goes through the
 * production entrances (createWorktree / preflightWorktree). Dependencies are
 * pre-installed and fingerprinted, so no package manager ever runs.
 */
import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { copyFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const infoCalls: string[] = [];
const warnCalls: unknown[][] = [];
mock.module('../../../../../config/logger', () => ({
  createLogger: () => ({
    info: (...args: unknown[]) => {
      infoCalls.push(args.map((a) => (typeof a === 'string' ? a : '')).join(' '));
    },
    warn: (...args: unknown[]) => {
      warnCalls.push(args);
    },
    error: () => {},
    debug: () => {},
  }),
}));

const { createWorktree } = await import('./worktree-create');
const { preflightWorktree, preflightReusedWorktree } = await import('./worktree-preflight');
// NOTE: Imported inside the tests, never statically: without the module the
// entrance tests must still run and fail on behaviour, not on the import.
const load = () => import('./project-worktree-prepare');

const HARNESS_DIRS = [
  '.agent-pids',
  '.worktrees',
  '.verification-logs',
  '.rapitas-verify-cache',
  '.wf-screens',
];
const HARNESS_LINES = HARNESS_DIRS.map((d) => `${d}/`);

let base: string;
let root: string;

const put = (dir: string, rel: string, body: string) => {
  const p = path.join(dir, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, body, 'utf8');
};

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

const untracked = (cwd: string) =>
  git(cwd, 'ls-files', '--others', '--exclude-standard').split('\n').filter(Boolean);

const excludeFile = () => path.join(root, '.git', 'info', 'exclude');

const excludeCount = (line: string) =>
  fs
    .readFileSync(excludeFile(), 'utf8')
    .split(/\r?\n/)
    .filter((l) => l === line).length;

const expectOneLineEach = () => {
  expect(HARNESS_LINES.map(excludeCount)).toEqual(HARNESS_LINES.map(() => 1));
};

const readIn = (dir: string, rel: string) => fs.readFileSync(path.join(dir, rel), 'utf8');
const existsIn = (dir: string, rel: string) => fs.existsSync(path.join(dir, rel));

/** Commit extra files into the root before a worktree is cut from it. */
const commit = (rel: string, body: string) => {
  put(root, rel, body);
  git(root, 'add', rel);
  git(root, 'commit', '-qm', `add ${rel}`);
};

const addWorktree = (name = 'task-1-x') => {
  const dir = path.join(root, '.worktrees', name);
  git(root, 'worktree', 'add', '-q', '-b', name, dir);
  return dir;
};

/** Root dependencies that the bootstrap accepts without installing anything. */
const installDependencies = async () => {
  for (const entry of ['.bin', 'zod']) {
    fs.mkdirSync(path.join(root, 'node_modules', entry), { recursive: true });
  }
  const { collectManifests, fingerprintManifests } = await import('./project-manifests');
  put(
    root,
    'node_modules/.rapitas-deps-fingerprint',
    fingerprintManifests(root, collectManifests(root)),
  );
};

/** Remove the fixture without following any junction. */
function removeTree(p: string): void {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(p);
  } catch {
    return;
  }
  if (st.isSymbolicLink()) {
    try {
      fs.unlinkSync(p);
    } catch {
      fs.rmdirSync(p);
    }
  } else if (st.isDirectory()) {
    for (const name of fs.readdirSync(p)) removeTree(path.join(p, name));
    fs.rmdirSync(p);
  } else {
    // git writes its object files read-only, which Windows refuses to unlink.
    fs.chmodSync(p, 0o666);
    fs.unlinkSync(p);
  }
}

beforeEach(() => {
  infoCalls.length = 0;
  warnCalls.length = 0;
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'proj-prepare-'));
  root = path.join(base, 'app');
  fs.mkdirSync(root);
  git(root, 'init', '-q', '-b', 'main');
  git(root, 'config', 'user.name', 'test');
  git(root, 'config', 'user.email', 'test@example.invalid');
  git(root, 'config', 'core.autocrlf', 'false');
  // The operator's global ignore list must not decide what these tests see.
  put(base, 'no-global-excludes', '');
  git(root, 'config', 'core.excludesFile', path.join(base, 'no-global-excludes'));
  put(root, 'package.json', '{}');
  put(root, '.gitignore', 'node_modules\n');
  git(root, 'add', '.');
  git(root, 'commit', '-qm', 'init');
});

afterEach(() => removeTree(base));

describe('lockfile のコピー', () => {
  test('準備するとルートの lockfile が作業場所にコピーされる', async () => {
    put(root, 'package-lock.json', 'root-lock');
    await installDependencies();

    const worktree = await createWorktree(root, 'feature/t1-x', 1);

    expect(readIn(worktree, 'package-lock.json')).toBe('root-lock');
    expect(untracked(worktree)).toContain('package-lock.json');
  });

  test('作業場所の lockfile は上書きしない', async () => {
    commit('package-lock.json', 'tracked-lock');
    put(root, 'package-lock.json', 'newer-root-lock');
    await installDependencies();
    const worktree = addWorktree();

    await preflightWorktree(worktree);

    expect(readIn(worktree, 'package-lock.json')).toBe('tracked-lock');
    await expect((await load()).copyRootLockfile(worktree)).resolves.toBe('present');
  });

  test('ルートに lockfile が無ければコピーせず記録を残す', async () => {
    await installDependencies();
    const worktree = addWorktree();

    await preflightWorktree(worktree);

    for (const name of ['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock']) {
      expect(existsIn(worktree, name)).toBe(false);
    }
    expect(infoCalls.filter((m) => m.includes('no lockfile at the project root'))).toHaveLength(1);
  });

  test('別名の lockfile があればコピーしない', async () => {
    commit('yarn.lock', 'tracked-yarn');
    put(root, 'package-lock.json', 'root-lock');
    await installDependencies();
    const worktree = addWorktree();

    await preflightWorktree(worktree);

    expect(existsIn(worktree, 'package-lock.json')).toBe(false);
    await expect((await load()).copyRootLockfile(worktree)).resolves.toBe('present');
  });

  test('ルートに複数あれば 1 つだけコピーする', async () => {
    put(root, 'package-lock.json', 'npm-lock');
    put(root, 'pnpm-lock.yaml', 'pnpm-lock');
    await installDependencies();
    const worktree = addWorktree();

    await preflightWorktree(worktree);

    expect(readIn(worktree, 'pnpm-lock.yaml')).toBe('pnpm-lock');
    expect(existsIn(worktree, 'package-lock.json')).toBe(false);
  });

  test('確認の後に現れた lockfile は上書きしない', async () => {
    put(root, 'package-lock.json', 'root-lock');
    const worktree = addWorktree();
    const { copyRootLockfile } = await load();

    const result = await copyRootLockfile(worktree, async (from, to, mode) => {
      fs.writeFileSync(to, 'arrived-in-between');
      await copyFile(from, to, mode);
    });

    expect(result).toBe('present');
    expect(readIn(worktree, 'package-lock.json')).toBe('arrived-in-between');
  });

  test('コピーに失敗しても投げず警告する', async () => {
    put(root, 'package-lock.json', 'root-lock');
    const worktree = addWorktree();
    const { copyRootLockfile } = await load();

    const result = await copyRootLockfile(worktree, async () => {
      throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
    });

    expect(result).toBe('failed');
    expect(warnCalls).toHaveLength(1);
  });

  test('作業場所でないパスには何もしない', async () => {
    put(root, 'package-lock.json', 'root-lock');
    const { copyRootLockfile } = await load();

    await expect(copyRootLockfile(root)).resolves.toBe('not-a-worktree');
  });

  test('依存の準備が失敗してもコピーする', async () => {
    put(root, 'package-lock.json', 'root-lock');
    const worktree = addWorktree();

    await preflightWorktree(worktree, {
      bootstrap: () => Promise.reject(new Error('install failed')),
    });

    expect(readIn(worktree, 'package-lock.json')).toBe('root-lock');
    expectOneLineEach();
  });
});

describe('info/exclude', () => {
  test('準備すると rapitas のフォルダは未追跡の一覧に現れない', async () => {
    await installDependencies();

    const worktree = await createWorktree(root, 'feature/t1-x', 1);
    for (const dir of HARNESS_DIRS) {
      put(worktree, `${dir}/probe.txt`, 'x');
      put(root, `${dir}/probe.txt`, 'x');
    }

    expectOneLineEach();
    for (const cwd of [worktree, root]) {
      expect(untracked(cwd).filter((f) => f.includes('probe.txt'))).toEqual([]);
    }
    expect(readIn(worktree, '.gitignore')).toBe('node_modules\n');
  });

  test('準備を 2 回続けても除外の行は増えない', async () => {
    await installDependencies();
    const worktree = addWorktree();

    await preflightWorktree(worktree);
    await preflightWorktree(worktree);

    expectOneLineEach();
  });

  test('後の追記は先の追記が終わるまで始まらない', async () => {
    const first = addWorktree('task-1-x');
    const second = addWorktree('task-2-x');
    const { excludeHarnessPaths } = await load();
    const started: number[] = [];
    let release = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });

    const a = excludeHarnessPaths(first, async () => {
      started.push(1);
      await gate;
      return 'added';
    });
    const b = excludeHarnessPaths(second, async () => {
      started.push(2);
      return 'added';
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(started).toEqual([1]);

    release();
    await Promise.all([a, b]);
    expect(started).toEqual([1, 2]);
  });

  test('追記に失敗しても投げず、次の追記は行われる', async () => {
    const worktree = addWorktree();
    const { excludeHarnessPaths } = await load();

    await excludeHarnessPaths(worktree, () => Promise.reject(new Error('EPERM')));
    await excludeHarnessPaths(worktree);

    expect(warnCalls).toHaveLength(1);
    expectOneLineEach();
  });
});

describe('再利用と rapitas の作業場所', () => {
  test('依存の導入を呼ばない再利用の経路でも lockfile と除外が用意される', async () => {
    put(root, 'package-lock.json', 'root-lock');
    await installDependencies();
    const worktree = await createWorktree(root, 'feature/t1-x', 1);
    const strip = () => {
      fs.rmSync(path.join(worktree, 'package-lock.json'), { force: true });
      fs.writeFileSync(excludeFile(), '');
      infoCalls.length = 0;
    };

    strip();
    const reused = await createWorktree(root, 'feature/t1-x', 1);

    expect(path.resolve(reused)).toBe(path.resolve(worktree));
    expect(readIn(worktree, 'package-lock.json')).toBe('root-lock');
    expectOneLineEach();
    expect(infoCalls.some((m) => m.includes('prepared the project dependencies'))).toBe(false);

    strip();
    const bootstrap = mock(() => Promise.resolve(undefined));
    await preflightReusedWorktree(worktree.replaceAll('\\', '/'), { bootstrap });

    expect(bootstrap).not.toHaveBeenCalled();
    expect(readIn(worktree, 'package-lock.json')).toBe('root-lock');
    expectOneLineEach();
  });

  test('rapitas の作業場所では何もしない', async () => {
    put(root, 'package-lock.json', 'root-lock');
    await installDependencies();
    const generated = addWorktree('task-1-x');
    const managed = addWorktree('task-2-x');
    put(managed, 'scripts/setup-worktree.cjs', '');
    fs.mkdirSync(path.join(managed, 'node_modules'));

    await preflightWorktree(managed);

    expect(existsIn(managed, 'package-lock.json')).toBe(false);
    expect(HARNESS_LINES.map(excludeCount)).toEqual(HARNESS_LINES.map(() => 0));

    // The same repository's generated-project worktree is prepared.
    await preflightWorktree(generated);
    expect(existsIn(generated, 'package-lock.json')).toBe(true);
  });
});
