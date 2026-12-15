/**
 * verification-timeout.test-harness
 *
 * Shared setup of the task 1860 timeout tests: the real checks, command runner and
 * triage run, while child process creation, the length of the command limits and
 * worktree removal are replaced. Import it before the code under test, from a test
 * file run with --isolate; it holds no test of its own.
 */
import { afterAll, beforeEach, mock } from 'bun:test';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const noop = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
mock.module('../../config/logger', () => ({
  createLogger: () => noop,
  logger: noop,
  getBackendLogFilePath: () => '/tmp/fake-backend.log',
}));

/** What a fake child does: never ends, or exits with output. */
export type Behaviour = 'hang' | { code: number; stdout?: string; stderr?: string };

/** Per-test controls of the fake children. */
export const fake = {
  behave: ((_line: string, _cwd: string) => ({ code: 0 })) as (
    line: string,
    cwd: string,
  ) => Behaviour,
  /** How a killed child reports its end; differs by platform. */
  killShape: [255, null] as [number | null, string | null],
};

function fakeChild(line: string, cwd: string) {
  const child = Object.assign(new EventEmitter(), {
    pid: undefined,
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
    kill: () => {
      setImmediate(() => {
        child.emit('exit', ...fake.killShape);
        child.emit('close', ...fake.killShape);
      });
      return true;
    },
  });
  const behaviour = fake.behave(line, cwd);
  if (behaviour !== 'hang') {
    setImmediate(() => {
      if (behaviour.stdout) child.stdout.emit('data', Buffer.from(behaviour.stdout));
      if (behaviour.stderr) child.stderr.emit('data', Buffer.from(behaviour.stderr));
      child.emit('exit', behaviour.code, null);
      child.emit('close', behaviour.code, null);
    });
  }
  return child;
}
const priority = await import('../agents/process-priority');
mock.module('../agents/process-priority', () => ({
  ...priority,
  spawnLowPriority: (line: string, _args: string[], options: { cwd?: string }) =>
    fakeChild(line, String(options.cwd)),
}));
mock.module('../agents/orchestrator/git-operations/worktree/worktree-ops', () => ({
  removeWorktree: async () => {},
}));

// The command limits (3, 2 and 5 minutes) elapse in milliseconds.
export const realSetTimeout = globalThis.setTimeout;
globalThis.setTimeout = ((fn: () => void, ms?: number) =>
  realSetTimeout(
    fn,
    ms === 180_000 || ms === 120_000 || ms === 300_000 ? 15 : ms,
  )) as unknown as typeof setTimeout;

const root = mkdtempSync(join(tmpdir(), 'rapitas-timeout-forms-'));
const originalTriage = process.env.RAPITAS_TEST_TRIAGE;
beforeEach(() => {
  delete process.env.RAPITAS_TEST_TRIAGE;
  fake.killShape = [255, null];
  fake.behave = () => ({ code: 0 });
});
afterAll(() => {
  globalThis.setTimeout = realSetTimeout;
  if (originalTriage === undefined) delete process.env.RAPITAS_TEST_TRIAGE;
  else process.env.RAPITAS_TEST_TRIAGE = originalTriage;
  rmSync(root, { recursive: true, force: true });
});

export const NODE_TEST = "const { test } = require('node:test');\ntest('a', () => {});\n";
export const BUN_TEST = "import { test } from 'bun:test';\ntest('a', () => {});\n";

/**
 * A project with every tool resolvable.
 *
 * @param name - Directory name, unique per use / ディレクトリ名
 * @param files - Files to write / 置くファイル
 * @param bunProject - Adds the bun test script and lockfile / bun プロジェクトにする
 * @returns Project directory / プロジェクトのディレクトリ
 */
export function project(name: string, files: Record<string, string>, bunProject = false): string {
  const dir = join(root, name);
  mkdirSync(join(dir, 'node_modules', '.bin'), { recursive: true });
  for (const tool of ['eslint', 'tsc', 'prettier']) {
    writeFileSync(join(dir, 'node_modules', '.bin', tool), '');
    writeFileSync(join(dir, 'node_modules', '.bin', `${tool}.cmd`), '');
  }
  writeFileSync(
    join(dir, 'package.json'),
    JSON.stringify(bunProject ? { scripts: { test: 'bun test' } } : {}),
  );
  if (bunProject) writeFileSync(join(dir, 'bun.lock'), '');
  writeFileSync(join(dir, 'tsconfig.json'), '{}');
  writeFileSync(join(dir, 'eslint.config.mjs'), 'export default [];');
  for (const [file, content] of Object.entries(files)) writeFileSync(join(dir, file), content);
  return dir;
}

/**
 * git and setup answers for the triage baseline.
 *
 * @param dir - Main repository root / リポジトリのルート
 * @param line - Command line / コマンド
 * @param files - Files that exist in the baseline / 基準側にあるファイル
 * @returns The answer, or null for any other command / 該当しなければ null
 */
export function triageGit(dir: string, line: string, files: string[]): Behaviour | null {
  if (line.startsWith('git worktree list')) return { code: 0, stdout: `worktree ${dir}\n` };
  if (line.startsWith('git worktree add')) {
    const baseline = /"([^"]+)"/.exec(line)![1]!;
    mkdirSync(join(baseline, 'scripts'), { recursive: true });
    writeFileSync(join(baseline, 'scripts', 'setup-worktree.cjs'), '');
    for (const file of files) writeFileSync(join(baseline, file), '');
    return { code: 0 };
  }
  if (line.startsWith('git ')) return { code: 0, stdout: 'abc123\n' };
  if (line.includes('setup-worktree.cjs')) return { code: 0 };
  return null;
}
