/**
 * file-scoped-runner
 *
 * Everything about the non-`node:test` runners: detecting bun / vitest,
 * building their command and the opt-in full-suite fallback. Not responsible
 * for choosing which tests are in scope (related-tests.ts, which imports this
 * module — never the reverse).
 */
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { quoteTestPaths } from './shell-safe-path';
import { resolveVerifyTestWorkers } from './test-parallelism';

/** The package-manager `exec` prefix for invoking a local bin, by lockfile. */
function execPrefix(projectRoot: string): string {
  if (existsSync(join(projectRoot, 'pnpm-lock.yaml'))) return 'pnpm exec';
  if (existsSync(join(projectRoot, 'yarn.lock'))) return 'yarn exec';
  return 'npx';
}

/** A test runner that can be scoped to individual files. */
export type FileScopedRunner = 'bun' | 'vitest';

/**
 * Detects which file-scopeable runner a project uses. The `package.json`
 * `test` script is checked FIRST because a project can have a `bun.lock`
 * present (e.g. generated as a CI side-effect) while its actual test runner
 * is vitest — trusting lockfile presence alone misclassified such projects
 * as bun and ran the wrong command (task 859).
 *
 * @param projectRoot - Nearest package.json dir / プロジェクトルート
 * @returns The detected runner, or null when undetectable / 検出結果
 */
export function detectFileScopedRunner(projectRoot: string): FileScopedRunner | null {
  let testScript = '';
  try {
    const pkg = JSON.parse(readFileSync(join(projectRoot, 'package.json'), 'utf8')) as {
      scripts?: Record<string, string>;
    };
    testScript = pkg.scripts?.test ?? '';
  } catch {
    testScript = '';
  }
  if (/\bvitest\b/.test(testScript)) return 'vitest';
  if (/^bun test/.test(testScript)) return 'bun';
  const usesBun =
    existsSync(join(projectRoot, 'bun.lockb')) || existsSync(join(projectRoot, 'bun.lock'));
  return usesBun ? 'bun' : null;
}

/**
 * The bun / vitest command for files that are not `node:test` files. Falls back
 * to `bun test --isolate` (the historical default for projects that can't be
 * classified).
 *
 * @param projectRoot - Nearest package.json dir / プロジェクトルート
 * @param files - Test files relative to projectRoot / 実行対象のテストファイル
 * @param cores - Logical cores (defaults to this host; tests inject) / 論理コア数
 * @returns Shell command string / 実行コマンド
 */
export function buildRunnerCommand(projectRoot: string, files: string[], cores?: number): string {
  const runner = detectFileScopedRunner(projectRoot);
  const quoted = quoteTestPaths(files);
  const workers = resolveVerifyTestWorkers(cores);
  if (runner === 'vitest') {
    const cap = workers === null ? '' : ` --maxWorkers=${workers}`;
    return `${execPrefix(projectRoot)} vitest run${cap} ${quoted}`;
  }
  // NOTE: --isolate gives each file its own module registry so mock.module
  // state cannot leak across files — eliminates false failures from contamination.
  // NOTE: Without --parallel, bun runs the files one by one in one process, so
  // file parallelism is already 1; --max-concurrency caps test.concurrent tests
  // inside a file (default 20). The heavy-check slot keeps it to one bun at a time.
  const cap = workers === null ? '' : ` --max-concurrency=${workers}`;
  return `bun test --isolate${cap} ${quoted}`;
}

/**
 * Commands for the non-`node:test` files; these require a `test` script.
 *
 * @param projectRoot - Nearest package.json dir / プロジェクトルート
 * @param files - Non-node test files in scope / node 以外の対象テスト
 * @param optIn - RAPITAS_VERIFY_TESTS value; undefined forbids the full suite / 全件実行の指定
 * @returns Commands, empty when nothing can run / 実行コマンド群
 */
export function buildScriptTestCommands(
  projectRoot: string,
  files: string[],
  optIn: string | undefined,
): string[] {
  try {
    const pkg = JSON.parse(readFileSync(join(projectRoot, 'package.json'), 'utf8')) as {
      scripts?: Record<string, string>;
    };
    if (!pkg.scripts?.test) return [];
  } catch {
    return [];
  }

  // bun and vitest are both file-scopeable (default-on, never full-suite).
  // NOTE: delegates to detectFileScopedRunner/buildRunnerCommand so this
  // decision lives in one place — a duplicate bun.lock-first check here once
  // misclassified vitest projects that happen to also have a bun.lock (#859).
  const runner = detectFileScopedRunner(projectRoot);
  if (runner === 'bun' || runner === 'vitest') {
    return files.length === 0 ? [] : [buildRunnerCommand(projectRoot, files)];
  }

  // Other non-bun/non-vitest runners can't be file-scoped reliably → full suite, opt-in only.
  if (optIn !== '1' && optIn !== 'true') return [];
  if (existsSync(join(projectRoot, 'pnpm-lock.yaml'))) return ['pnpm run test'];
  if (existsSync(join(projectRoot, 'yarn.lock'))) return ['yarn run test'];
  return ['npm run test'];
}
