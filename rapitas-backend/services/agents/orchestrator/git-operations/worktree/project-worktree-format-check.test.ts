/**
 * project-worktree-format-check.test
 *
 * A generated project's whole-tree format check (`prettier --check .`) must not
 * fail on what rapitas itself writes into the worktree (task 2042, 2026-12-19),
 * and must still fail on the project's own files. Every case runs a real git
 * repository and the real prettier, without any prettier config, and goes
 * through the production entrances. Nothing is installed.
 */
import { afterEach, beforeEach, describe, expect, mock, setDefaultTimeout, test } from 'bun:test';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';

const warnCalls: unknown[][] = [];
mock.module('../../../../../config/logger', () => ({
  createLogger: () => ({
    info: () => {},
    warn: (...args: unknown[]) => {
      warnCalls.push(args);
    },
    error: () => {},
    debug: () => {},
  }),
}));

const { createWorktree } = await import('./worktree-create');
const { preflightWorktree } = await import('./worktree-preflight');
const { installWorktreeDependencies } = await import('./dependency-installer');
const { readLaunchHistory, recordLaunchProcesses } =
  await import('../../../verification/runtime-smoke/runtime-launch-history');
// NOTE: Imported inside the tests: without the module the entrance tests must
// still run and fail on behaviour, not on the import.
const load = () => import('./wrapper-format');

setDefaultTimeout(60_000);

const PRETTIER_DIR = path.dirname(createRequire(import.meta.url).resolve('prettier/package.json'));
const PRETTIER_BIN = path.join(PRETTIER_DIR, 'bin', 'prettier.cjs');
const WRAPPER = 'scripts/run-checked.cjs';
/** Unformatted by prettier's defaults (single quotes). */
const UNFORMATTED = "/* eslint-disable */\nconst a = 'x';\n";

let base: string;
let root: string;

const put = (dir: string, rel: string, body: string) => {
  const p = path.join(dir, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, body, 'utf8');
};
const readIn = (dir: string, rel: string) => fs.readFileSync(path.join(dir, rel), 'utf8');
const existsIn = (dir: string, rel: string) => fs.existsSync(path.join(dir, rel));

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

const commit = (rel: string, body: string) => {
  put(root, rel, body);
  git(root, 'add', rel);
  git(root, 'commit', '-qm', `add ${rel}`);
};

const addWorktree = () => {
  const dir = path.join(root, '.worktrees', 'task-1-x');
  git(root, 'worktree', 'add', '-q', '-b', 'task-1-x', dir);
  return dir;
};

const excludeWrapper = () =>
  fs.appendFileSync(path.join(root, '.git', 'info', 'exclude'), `\n${WRAPPER}\n`);

/** Exit code of the placed wrapper running a command that exits 3. */
const runWrapper = (cwd: string) =>
  spawnSync('node', [WRAPPER, '--', 'node -e "process.exit(3)"'], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, RAPITAS_KILL_AUDIT_DIR: path.join(base, 'audit') },
  }).status;

const check = (cwd: string) => {
  const result = spawnSync('node', [PRETTIER_BIN, '--check', '.'], { cwd, encoding: 'utf8' });
  return { status: result.status, output: `${result.stdout}${result.stderr}` };
};

/** Root dependencies the bootstrap accepts without installing anything. */
const installDependencies = async (prettierTarget: string | null = PRETTIER_DIR) => {
  fs.mkdirSync(path.join(root, 'node_modules', '.bin'), { recursive: true });
  // The bootstrap also wants one real package next to .bin.
  fs.mkdirSync(path.join(root, 'node_modules', 'zod'), { recursive: true });
  if (prettierTarget) {
    fs.symlinkSync(prettierTarget, path.join(root, 'node_modules', 'prettier'), 'junction');
  }
  const { collectManifests, fingerprintManifests } = await import('./project-manifests');
  put(
    root,
    'node_modules/.rapitas-deps-fingerprint',
    fingerprintManifests(root, collectManifests(root)),
  );
};

/** A prettier whose CLI runs `body` instead of formatting. */
const fakePrettier = (body: string) => {
  const dir = path.join(base, 'fake-prettier');
  put(dir, 'package.json', '{ "name": "prettier", "version": "3.0.0", "bin": "./cli.cjs" }');
  put(dir, 'cli.cjs', body);
  return dir;
};

const launch = (worktree: string) =>
  recordLaunchProcesses(
    worktree,
    [
      {
        pid: 4242,
        parentPid: 1,
        birth: '123456',
        exe: 'app.exe',
        command: `"${worktree}/app.exe" --serve --port 8090`,
      },
    ],
    'root',
  );

/** Remove the fixture without following any junction (the real prettier is behind one). */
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
    fs.chmodSync(p, 0o666);
    fs.unlinkSync(p);
  }
}

beforeEach(() => {
  warnCalls.length = 0;
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'proj-format-'));
  root = path.join(base, 'app');
  fs.mkdirSync(root);
  git(root, 'init', '-q', '-b', 'main');
  git(root, 'config', 'user.name', 'test');
  git(root, 'config', 'user.email', 'test@example.invalid');
  git(root, 'config', 'core.autocrlf', 'false');
  put(base, 'no-global-excludes', '');
  git(root, 'config', 'core.excludesFile', path.join(base, 'no-global-excludes'));
  put(root, 'package.json', '{\n  "devDependencies": {\n    "prettier": "^3.0.0"\n  }\n}\n');
  put(root, '.gitignore', 'node_modules\n');
  put(root, 'src/index.js', 'export const answer = 42;\n');
  git(root, 'add', '.');
  git(root, 'commit', '-qm', 'init');
});

afterEach(() => removeTree(base));

describe('生成プロジェクトの全体の整形検査', () => {
  test('準備と履歴の書き込み後も prettier --check が通る', async () => {
    await installDependencies();
    const worktree = await createWorktree(root, 'feature/t1-x', 1);
    expect(await launch(worktree)).toBe(true);

    const result = check(worktree);

    expect(result.output).not.toContain('[warn]');
    expect(result.status).toBe(0);
    expect(existsIn(worktree, WRAPPER)).toBe(true);
    expect((await readLaunchHistory(worktree)).map((r) => r.pid)).toEqual([4242]);
    expect(git(worktree, 'status', '--porcelain')).toBe('');
  });

  test('追跡ファイルの整形の崩れは今までどおり検出される', async () => {
    await installDependencies();
    const worktree = await createWorktree(root, 'feature/t1-x', 1);
    await launch(worktree);
    put(worktree, 'src/index.js', "export const answer   =  '42'\n");

    const result = check(worktree);

    expect(result.status).toBe(1);
    expect(result.output).toContain('src/index.js');
    expect(git(worktree, 'status', '--porcelain').trim()).toBe('M src/index.js');
  });

  test('再利用した作業場所の旧履歴を引き継いで検査が通る', async () => {
    await installDependencies();
    const worktree = await createWorktree(root, 'feature/t1-x', 1);
    await launch(worktree);
    const [recorded] = await readLaunchHistory(worktree);
    fs.rmSync(path.join(worktree, '.agent-pids'), { recursive: true, force: true });
    const legacy = '.agent-pids/runtime-launch-history.json';
    put(worktree, legacy, JSON.stringify({ version: 1, entries: [recorded] }));
    expect(check(worktree).output).toContain('runtime-launch-history.json');

    await createWorktree(root, 'feature/t1-x', 1);

    expect(existsIn(worktree, legacy)).toBe(false);
    expect(await readLaunchHistory(worktree)).toEqual([recorded]);
    expect(check(worktree).status).toBe(0);
  });

  test('再利用した作業場所の未整形コピーを整形する', async () => {
    await installDependencies();
    const worktree = await createWorktree(root, 'feature/t1-x', 1);
    put(worktree, WRAPPER, UNFORMATTED);

    await createWorktree(root, 'feature/t1-x', 1);

    expect(readIn(worktree, WRAPPER)).toBe('/* eslint-disable */\nconst a = "x";\n');
  });

  test('依存の入口で置いたラッパーも prettier --check を通る', async () => {
    await installDependencies();
    const worktree = addWorktree();

    await installWorktreeDependencies(worktree);

    expect(existsIn(worktree, WRAPPER)).toBe(true);
    const result = check(worktree);
    expect(result.output).not.toContain('run-checked');
    expect(result.status).toBe(0);
  });

  test('依存の入口で置いたラッパーが起動して終了コードを返す', async () => {
    await installDependencies();
    const worktree = addWorktree();

    await installWorktreeDependencies(worktree);

    expect(runWrapper(worktree)).toBe(3);
  });

  test('再利用した作業場所の本体だけのコピーを補修する', async () => {
    await installDependencies();
    const worktree = addWorktree();
    // A copy as an earlier rapitas left it: the body alone, marked.
    const body = readIn(path.resolve(import.meta.dir, '../../../../../..'), WRAPPER);
    put(worktree, WRAPPER, body.replace(/^(#!.*\n)/, '$1/* eslint-disable */\n'));
    excludeWrapper();

    await preflightWorktree(worktree);
    await preflightWorktree(worktree);

    expect(runWrapper(worktree)).toBe(3);
    expect(check(worktree).status).toBe(0);
    expect(warnCalls).toEqual([]);
  });

  test('依存と同じパスの利用者ファイルは残して警告する', async () => {
    await installDependencies();
    const worktree = addWorktree();
    const rel = 'scripts/run-checked/args.cjs';
    put(worktree, rel, "const own = 'x';\n");

    await installWorktreeDependencies(worktree);

    expect(readIn(worktree, rel)).toBe("const own = 'x';\n");
    expect(warnCalls.some((c) => JSON.stringify(c).includes(rel))).toBe(true);
  });

  test('rapitas の作業場所では整形も移行もしない', async () => {
    await installDependencies();
    const worktree = addWorktree();
    put(worktree, 'scripts/setup-worktree.cjs', '');
    put(worktree, WRAPPER, UNFORMATTED);
    put(worktree, '.agent-pids/runtime-launch-history.json', '{}');
    fs.mkdirSync(path.join(worktree, 'node_modules'));
    excludeWrapper();

    await preflightWorktree(worktree);

    expect(readIn(worktree, WRAPPER)).toBe(UNFORMATTED);
    expect(existsIn(worktree, '.agent-pids/runtime-launch-history.json')).toBe(true);
  });
});

describe('整形する条件', () => {
  const noInstall = { bootstrap: () => Promise.resolve(undefined) };

  /** An untracked, excluded copy that prettier would change. */
  const placeCopy = () => {
    const worktree = addWorktree();
    put(worktree, WRAPPER, UNFORMATTED);
    excludeWrapper();
    return worktree;
  };

  test('prettier が無ければ整形しない', async () => {
    await installDependencies(null);
    const worktree = placeCopy();

    await preflightWorktree(worktree, noInstall);
    expect(readIn(worktree, WRAPPER)).toBe(UNFORMATTED);

    fs.rmSync(path.join(worktree, 'package.json'));
    await preflightWorktree(worktree, noInstall);
    expect(readIn(worktree, WRAPPER)).toBe(UNFORMATTED);
    await expect((await load()).formatRunCheckedWrapper(worktree)).resolves.toBe('skipped');
  });

  test('追跡されたラッパーは整形しない', async () => {
    commit(WRAPPER, UNFORMATTED);
    await installDependencies();
    const worktree = addWorktree();
    excludeWrapper();

    await preflightWorktree(worktree);

    expect(readIn(worktree, WRAPPER)).toBe(UNFORMATTED);
    expect(git(worktree, 'status', '--porcelain')).toBe('');
  });

  test('利用者のラッパーは整形しない', async () => {
    await installDependencies();
    const worktree = addWorktree();
    // Excluded but without rapitas's own line, then with the line but not excluded.
    const own = "const a = 'x';\n";
    put(worktree, WRAPPER, own);
    excludeWrapper();
    await preflightWorktree(worktree);
    expect(readIn(worktree, WRAPPER)).toBe(own);

    fs.writeFileSync(path.join(root, '.git', 'info', 'exclude'), '');
    put(worktree, WRAPPER, UNFORMATTED);
    await preflightWorktree(worktree);
    expect(readIn(worktree, WRAPPER)).toBe(UNFORMATTED);
  });

  test('整形を二重に呼んでも内容が変わらない', async () => {
    await installDependencies();
    const worktree = await createWorktree(root, 'feature/t1-x', 1);
    const once = readIn(worktree, WRAPPER);
    const { formatRunCheckedWrapper } = await load();

    await Promise.all([formatRunCheckedWrapper(worktree), formatRunCheckedWrapper(worktree)]);

    expect(readIn(worktree, WRAPPER)).toBe(once);
    expect(check(worktree).status).toBe(0);
  });

  test('整形に失敗しても準備は続く', async () => {
    await installDependencies(fakePrettier('process.exit(2);'));
    const worktree = placeCopy();

    await expect(preflightWorktree(worktree)).resolves.toBeUndefined();

    expect(readIn(worktree, WRAPPER)).toBe(UNFORMATTED);
    expect(warnCalls.some((c) => String(c[1]).includes('could not format'))).toBe(true);
  });

  test('整形が時間切れでも投げずに戻る', async () => {
    await installDependencies(fakePrettier('setTimeout(() => {}, 30000);'));
    const worktree = placeCopy();
    fs.symlinkSync(
      path.join(root, 'node_modules'),
      path.join(worktree, 'node_modules'),
      'junction',
    );
    const { formatRunCheckedWrapper } = await load();

    await expect(formatRunCheckedWrapper(worktree, 500)).resolves.toBe('failed');
    expect(readIn(worktree, WRAPPER)).toBe(UNFORMATTED);
  });
});
