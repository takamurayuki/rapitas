/**
 * screen-result-diff.routes.test
 *
 * GET /workflow/tasks/:taskId/screen-result-diff (#2311) over real git repositories: committed
 * and untracked files, the 3000-line cut, and the answers when there is nothing to read.
 */
import { describe, it, expect, mock, beforeEach, afterEach } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { ScreenDiff } from '../../services/workflow/screen-mock/screen-diff-check';

const logger = { info() {}, warn() {}, error() {}, debug() {} };
let sessionDir: string | null = null;
const prisma = {
  agentSession: {
    findFirst: async () => (sessionDir ? { worktreePath: sessionDir } : null),
  },
  agentExecutionConfig: { findUnique: async () => null },
  task: { findUnique: async () => ({ theme: { defaultBranch: 'main' } }) },
};
mock.module('../../config', () => ({ prisma, createLogger: () => logger }));
mock.module('../../config/database', () => ({ prisma }));
mock.module('../../config/logger', () => ({ createLogger: () => logger, logger }));

const realCheck = (await import('../../services/workflow/screen-mock/screen-diff-check'))
  .checkScreenDiff;
let forced: ScreenDiff | null = null;
mock.module('../../services/workflow/screen-mock/screen-diff-check', () => ({
  checkScreenDiff: async (taskId: number) => forced ?? (await realCheck(taskId)),
}));

const { default: routes } = await import('./screen-result-diff.routes');

const dirs: string[] = [];
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
    cwd,
    stdio: 'pipe',
  });
const write = (root: string, file: string, body = 'x\n') => {
  mkdirSync(dirname(join(root, file)), { recursive: true });
  writeFileSync(join(root, file), body);
};
function repo() {
  const dir = mkdtempSync(join(tmpdir(), 'screen-result-diff-'));
  dirs.push(dir);
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'core.autocrlf', 'false');
  write(dir, 'src/old.ts');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'base');
  git(dir, 'checkout', '-q', '-b', 'task');
  return (sessionDir = dir);
}
const get = async (taskId: string | number = 2311) => {
  const res = await routes.handle(
    new Request(`http://localhost/workflow/tasks/${taskId}/screen-result-diff`),
  );
  return { status: res.status, headers: res.headers, body: await res.json() };
};
const lines = (n: number) => Array.from({ length: n }, (_, i) => `line ${i}\n`).join('');

beforeEach(() => {
  sessionDir = null;
  forced = null;
});
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('GET screen-result-diff', () => {
  it('scene 2: committed and untracked files are in the diff', async () => {
    const dir = repo();
    write(dir, 'src/committed.ts', 'const committed = 1;\n');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'work');
    write(dir, 'src/untracked.ts', 'const untracked = 2;\n');
    const { status, headers, body } = await get();
    expect(status).toBe(200);
    expect(headers.get('cache-control')).toBe('no-store');
    expect(body.files.sort()).toEqual(['src/committed.ts', 'src/untracked.ts']);
    expect(body.diff).toContain('+const committed = 1;');
    expect(body.diff).toContain('+const untracked = 2;');
    expect(body.truncatedLines).toBe(0);
  });

  it('no change answers an empty diff', async () => {
    repo();
    expect((await get()).body).toEqual({ files: [], diff: '', truncatedLines: 0 });
  });

  it('3000 lines are not cut', async () => {
    // Six header lines come before the body of a new file.
    write(repo(), 'src/big.ts', lines(2994));
    const { body } = await get();
    expect(body.diff.split('\n')).toHaveLength(3000);
    expect(body.truncatedLines).toBe(0);
  });

  it('scene 4: 3100 lines are cut at 3000', async () => {
    write(repo(), 'src/big.ts', lines(3094));
    const { body } = await get();
    expect(body.diff.split('\n')).toHaveLength(3000);
    expect(body.truncatedLines).toBe(100);
  });

  it('reads a non-ASCII path', async () => {
    write(repo(), 'src/画面 一覧.ts', 'const a = 1;\n');
    const { body } = await get();
    expect(body.files).toEqual(['src/画面 一覧.ts']);
    expect(body.diff).toContain('+const a = 1;');
  });

  it("leaves out rapitas' own untracked work files", async () => {
    const dir = repo();
    write(dir, '.wf-note.md', 'secret note\n');
    write(dir, '.wf-screens/page.html', 'secret page\n');
    expect((await get()).body).toEqual({ files: [], diff: '', truncatedLines: 0 });
  });

  it('404 without a directory or a row id', async () => {
    expect((await get()).status).toBe(404);
    repo();
    expect((await get('abc')).status).toBe(404);
  });

  it('a git failure answers 500', async () => {
    forced = { kind: 'none', dir: repo(), base: 'no-such-base' };
    const { status, body } = await get();
    expect(status).toBe(500);
    expect(body.success).toBe(false);
  });

  it('is part of the workflow routes', () => {
    const barrel = readFileSync(join(import.meta.dir, 'index.ts'), 'utf-8');
    expect(barrel).toContain('.use(screenResultDiffRoute)');
  });
});
