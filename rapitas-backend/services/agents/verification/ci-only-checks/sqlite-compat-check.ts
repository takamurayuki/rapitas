/**
 * ci-only-checks/sqlite-compat-check
 *
 * Runs the changed tests that CI's "Test SQLite Compatible Suite" lists, under
 * that job's env (task 1686). The scoped `test` check keeps running them under
 * the parent env; this one does not replace it. Changed sources and unchanged
 * listed tests are left to CI.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnQuiet } from '../quiet-verification';
import { isShellSafePath, quoteTestPaths } from '../shell-safe-path';
import { MAX_DETAIL_CHARS, type VerificationCheck } from '../verification-check-types';
import { runMeasuredTests } from '../verification-test-measurement';
import { runCmd, type CmdResult } from '../verify-command-runner';

const BACKEND = 'rapitas-backend';
const LIST = `${BACKEND}/scripts/sqlite-compat-tests.txt`;
const TIMEOUT_MS = 300_000;

// NOTE: Pinned to the env of the `test-sqlite` job in .github/workflows/test-lint.yml.
const CI_ENV = { RAPITAS_DB_PROVIDER: 'sqlite', DATABASE_URL: 'file:./rapitas-ci.db' };

/** Runs one test command with an explicit env. */
export type SqliteRun = (
  command: string,
  cwd: string,
  timeoutMs: number,
  env: NodeJS.ProcessEnv,
) => Promise<CmdResult>;

const runWithEnv: SqliteRun = (command, cwd, timeoutMs, env) =>
  runCmd(command, cwd, {
    timeoutMs,
    heavy: true,
    spawn: (line, options) => spawnQuiet(line, { ...options, env }),
  });

/**
 * The parent env with the CI values forced over it. Never a fallback: an
 * inherited DATABASE_URL may point at the live database.
 *
 * @param base - Parent environment / 親の環境変数
 * @returns Environment for the test child / テストの子プロセスの環境変数
 */
export function sqliteCompatEnv(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  // Windows names are case-insensitive: a differently-cased copy must not survive.
  const kept = Object.entries(base).filter(([name]) => !(name.toUpperCase() in CI_ENV));
  return { ...Object.fromEntries(kept), ...CI_ENV } as NodeJS.ProcessEnv;
}

/** Listed tests (relative to rapitas-backend/) that this diff changed and still exist. */
function changedListedTests(workdir: string, allChanged: string[]): string[] {
  const changed = new Set(allChanged.map((f) => f.replace(/\\/g, '/')));
  const listed = readFileSync(join(workdir, LIST), 'utf8')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('#'));
  return [...new Set(listed)].filter(
    (f) => changed.has(`${BACKEND}/${f}`) && existsSync(join(workdir, BACKEND, f)),
  );
}

const unverifiable = (details: string): VerificationCheck => ({
  name: 'sqlite-compat',
  ran: false,
  ok: false,
  errorCount: 0,
  details,
  unverifiable: true,
});

async function runTargets(
  workdir: string,
  files: string[],
  run: SqliteRun,
): Promise<VerificationCheck> {
  const env = sqliteCompatEnv(process.env);
  const started = Date.now();
  const measured = await runMeasuredTests(
    [`bun test --isolate ${quoteTestPaths(files)}`],
    join(workdir, BACKEND),
    TIMEOUT_MS,
    (command, cwd, timeoutMs) => run(command, cwd, timeoutMs, env),
  );
  const elapsed = `所要 ${Date.now() - started} ms`;
  const { command } = measured.runs[0]!;
  const res = measured.runs[0]!.res as CmdResult;
  const output = `${res.stdout}\n${res.stderr}`.trim().slice(-(MAX_DETAIL_CHARS - 400));
  if (res.failure === 'spawn') return unverifiable(`${elapsed}\n${command} を起動できません`);
  // NOTE: The runner reports a signal kill as code 0 + failure 'signal', so
  // code 0 alone does not mean the tests ran to completion.
  const ok = res.code === 0 && !res.failure;
  return {
    name: 'sqlite-compat',
    ran: true,
    ok,
    errorCount: ok ? 0 : 1,
    passedCount: measured.passedCount,
    ...(ok ? {} : { failureFiles: files.map((f) => `${BACKEND}/${f}`) }),
    details: ok
      ? `${elapsed}\nSQLite 互換の env で ${files.length} ファイル passed`
      : `${elapsed}\n${command} failed（SQLite 互換の env、code ${res.code}${res.failure ? ` ${res.failure}` : ''}）:\n${output}`,
  };
}

/**
 * CI's SQLite compatible suite, scoped to the changed tests on its list.
 *
 * @param workdir - Worktree root / worktree ルート
 * @param allChanged - Every changed path / 全変更パス
 * @param deps - Test override for the runner / テスト用の実行器差し替え
 * @returns The check, or null when the repository has no list / 一覧がなければ null
 */
export async function sqliteCompatCheck(
  workdir: string,
  allChanged: string[],
  deps: { run?: SqliteRun } = {},
): Promise<VerificationCheck | null> {
  if (!existsSync(join(workdir, LIST))) return null;
  try {
    const files = changedListedTests(workdir, allChanged);
    const skipped = { name: 'sqlite-compat' as const, ran: false, ok: true, errorCount: 0 };
    if (files.length === 0) {
      return { ...skipped, details: '対象なし（SQLite 互換の一覧にある変更テストはありません）' };
    }
    const flag = (process.env.RAPITAS_VERIFY_TESTS ?? '').trim().toLowerCase();
    if (flag === '0' || flag === 'false') {
      return { ...skipped, notExecuted: true, details: 'RAPITAS_VERIFY_TESTS でテストが無効' };
    }
    const unsafe = files.filter((f) => !isShellSafePath(f));
    if (unsafe.length > 0) {
      return {
        ...skipped,
        ran: true,
        ok: false,
        errorCount: unsafe.length,
        failureFiles: unsafe.map((f) => `${BACKEND}/${f}`),
        details: `シェルで安全に渡せないパス: ${unsafe.join(', ')}`,
      };
    }
    return await runTargets(workdir, files, deps.run ?? runWithEnv);
  } catch (err) {
    // Fail closed: an unreadable list or a crashed runner measured nothing.
    return unverifiable(`SQLite 互換の検査を実行できません: ${String(err)}`);
  }
}
