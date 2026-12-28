/**
 * test-triage-measured
 *
 * Command-level runners for test triage: the measured single-file test run (which
 * yields the passed count the report needs) and the baseline git / setup runners.
 * Split out of test-triage.ts (file-size limit, task 1864). Not responsible for
 * classifying failures — see test-triage.ts.
 */
import { runCmd, type CmdResult, type RunCmdOptions } from './verify-command-runner';
import { existsSync } from 'fs';
import { join } from 'path';
import { bootstrapProjectDependencies } from '../orchestrator/git-operations/worktree/project-dependency-bootstrap';
import { createLogger } from '../../../config/logger';
import { buildFileScopedCommand } from './related-tests';
import { runMeasuredTest } from './verification-test-measurement';

const log = createLogger('agents:verification:test-triage');

/** Per-test-file timeout for individual triage runs. */
const TRIAGE_TEST_TIMEOUT_MS = 120_000;
export const TRIAGE_CMD_TIMEOUT_MS = 10_000;
/**
 * Budget for a project's own `scripts/setup-worktree.cjs`.
 *
 * Generous because it may install dependencies for a whole baseline worktree.
 * NOTE(#1339): named and injectable rather than an inline `120_000`, because
 * bun's per-test budget is 5000ms — so a test exercising this path could only
 * ever fail on the harness, never reach the timeout branch. Tests pass a small
 * value; nothing in production does.
 */
export const SETUP_SCRIPT_TIMEOUT_MS = 120_000;
/**
 * Baseline worktree create/setup attempts (initial + retries). Dozens of
 * worktrees run concurrently, so a transient git lock / I/O hiccup is the
 * common cause; one retry absorbs it without delaying a genuinely broken
 * environment's fall-through to "indeterminate" for long (task 659).
 */
export const BASELINE_INFRA_ATTEMPTS = 2;
/** Pause between baseline infra attempts — a small wait for the git index lock to clear. */
export const DEFAULT_RETRY_DELAY_MS = 300;

/** Why a baseline worktree could not be prepared (task 1172). */
export type SetupFailureKind =
  | 'worktree-add'
  | 'bootstrap-error'
  | 'script-exit'
  | 'script-timeout';

const FAILURE_REASON_MAX_CHARS = 500;
/** Latest failure per baseline dir; consumed by the final WARN so the log names the cause. */
const setupFailures = new Map<string, { kind: SetupFailureKind; reason: string }>();

function recordSetupFailure(dir: string, kind: SetupFailureKind, text: string): void {
  setupFailures.set(dir, { kind, reason: text.trim().slice(-FAILURE_REASON_MAX_CHARS) });
}

/**
 * Returns and clears the last recorded setup failure for a baseline dir.
 *
 * @param dir - Baseline worktree path / ベースライン worktree のパス
 * @returns The failure, or undefined when none was recorded / 記録された失敗
 */
export function takeSetupFailure(
  dir: string,
): { kind: SetupFailureKind; reason: string } | undefined {
  const failure = setupFailures.get(dir);
  setupFailures.delete(dir);
  return failure;
}

// NOTE: The git / setup runner now delegates to runCmd (not heavy) so the spawn,
// capture and timeout logic lives in one place (task 1553 R6).
export function runTriageCmd(
  command: string,
  cwd: string,
  timeoutMs: number = TRIAGE_CMD_TIMEOUT_MS,
): Promise<CmdResult> {
  return runCmd(command, cwd, { timeoutMs });
}

/** Resolves the merge-base commit the worktree branched from. Returns null when undetermined. */
export async function resolveBaseCommit(workdir: string): Promise<string | null> {
  for (const candidate of ['develop', 'main', 'master']) {
    const res = await runTriageCmd(`git merge-base HEAD ${candidate}`, workdir);
    if (res.code === 0 && res.stdout.trim()) return res.stdout.trim();
  }
  return null;
}

/** Gets the main repository root by reading the first `git worktree list` entry. */
export async function getMainRepoRoot(workdir: string): Promise<string | null> {
  const res = await runTriageCmd('git worktree list --porcelain', workdir);
  if (res.code !== 0) return null;
  const match = res.stdout.match(/^worktree (.+)$/m);
  return match ? match[1]!.trim() : null;
}

/**
 * Runs one triage test command as a heavy check via runCmd, so a timed-out
 * run keeps the cross-task slot until its child really closes (task 1553 R6).
 * The caller still gets code 124 at once on a timeout.
 *
 * @param command - Test command line. / テストのコマンド
 * @param projectRoot - Directory to run in. / 実行するディレクトリ
 * @param overrides - Timeout / spawn / kill overrides, mainly for tests. / テスト用差し替え
 * @returns Exit code and output (124 = timed out). / 終了コードと出力
 */
export function runTriageTestCommand(
  command: string,
  projectRoot: string,
  overrides: Pick<RunCmdOptions, 'timeoutMs' | 'spawn' | 'killTree' | 'killGraceMs'> = {},
): Promise<CmdResult> {
  return runCmd(command, projectRoot, {
    heavy: true,
    timeoutMs: TRIAGE_TEST_TIMEOUT_MS,
    ...overrides,
  });
}

/** Creates a detached git worktree at the given commit. Returns true on success. */
export async function defaultCreateWorktree(
  mainRepoRoot: string,
  baselineDir: string,
  baseCommit: string,
): Promise<boolean> {
  const res = await runTriageCmd(
    `git worktree add --detach "${baselineDir}" ${baseCommit}`,
    mainRepoRoot,
    30_000,
  );
  if (res.code !== 0) {
    log.warn({ err: res.stderr }, 'test-triage: git worktree add failed');
    recordSetupFailure(baselineDir, 'worktree-add', res.stderr);
  }
  return res.code === 0;
}

/**
 * Prepares a baseline worktree's dependencies: setup-worktree.cjs when present
 * (rapitas itself), otherwise the generated-project bootstrap.
 *
 * @param baselineDir - Baseline worktree path / ベースライン worktree のパス
 * @param bootstrapFn - Bootstrap for projects without the script / スクリプト不在時の準備関数
 * @returns true when ready, false on a retryable failure, 'no-manifest' when the baseline
 *   has no dependency manifest / 準備完了で true、失敗で false、マニフェスト無しで 'no-manifest'
 */
export async function defaultSetupWorktree(
  baselineDir: string,
  bootstrapFn: typeof bootstrapProjectDependencies = bootstrapProjectDependencies,
  /** Budget for the project's setup script. */
  timeoutMs: number = SETUP_SCRIPT_TIMEOUT_MS,
  /**
   * How to run the setup script. Injectable so unit tests do not spawn a real
   * process (#1339).
   *
   * Measured reason: these tests created a real `node` through a shell — two
   * process creations on Windows — and that cost, not the code under test, was
   * what failed. bun's default 5000ms budget was being exceeded at
   * 5015-5032ms; raising it to 30s still produced **3/5 green** under two
   * concurrent typechecks, with the suite taking 122s per run. Process
   * creation here is pathologically slow under contention, so no budget is
   * both generous enough to be reliable and tight enough to be a backstop.
   * The logic is asserted through this seam instead, and one separate test
   * still spawns for real to pin the command line.
   */
  runCmd: typeof runTriageCmd = runTriageCmd,
): Promise<boolean | 'no-manifest'> {
  const setupScript = join(baselineDir, 'scripts', 'setup-worktree.cjs');
  if (!existsSync(setupScript)) {
    // NOTE: Generated projects never ship this script; returning false here failed every
    // retry and left the test gate open (task 1161). Same fallback as dependency-installer.ts.
    try {
      const res = await bootstrapFn(baselineDir);
      log.info({ baselineDir, ...res }, 'test-triage: baseline prepared via project bootstrap');
      // Not success: a dependency-less baseline fails every test, which would
      // misclassify agent-introduced failures as pre-existing.
      if (res.action === 'skipped' && res.detail.includes('no manifest')) return 'no-manifest';
      return true;
    } catch (err) {
      log.warn({ err, baselineDir }, 'test-triage: project bootstrap failed in baseline');
      recordSetupFailure(
        baselineDir,
        'bootstrap-error',
        err instanceof Error ? err.message : String(err),
      );
      return false;
    }
  }
  const res = await runCmd(`node "${setupScript}"`, baselineDir, timeoutMs);
  if (res.code !== 0) {
    log.warn({ err: res.stderr }, 'test-triage: setup-worktree.cjs failed in baseline');
    // runTriageCmd reports a timeout as exit 124
    recordSetupFailure(
      baselineDir,
      res.code === 124 ? 'script-timeout' : 'script-exit',
      res.stderr,
    );
  }
  return res.code === 0;
}

/**
 * Forgets any setup failure recorded for a baseline dir (cleanup after triage).
 *
 * @param dir - Baseline worktree path / ベースライン worktree のパス
 */
export function clearSetupFailure(dir: string): void {
  setupFailures.delete(dir);
}

/** Outcome of one measured single-file run. */
export interface MeasuredFileResult {
  /** True when the file failed; a timeout (124) is NOT a failure (see measureTestFile). */
  failed: boolean;
  /** Passed cases read from the runner report; undefined when unreadable. */
  passedCount?: number;
  /** Why the count is missing; set whenever `passedCount` is undefined. */
  unreadableReason?: string;
  /** Failed test items read from the report; absent when none could be read. */
  failedNames?: string[];
  /** Set when the failed item names cannot be compared between versions. */
  ambiguousNames?: true;
  /** Set on an unnamed failure that must not be called pre-existing. */
  unnamedUnconfirmed?: true;
}

/**
 * Runs a single test file with a report reader and returns failure plus passed count.
 * A timeout (exit code 124) is treated as NOT failing to avoid classifying
 * slow baseline tests as "pre-existing" when they actually timed out — but its
 * count is unreadable, so the caller can never turn it into a claimed pass.
 *
 * @param file - Test file relative to the project root / プロジェクト相対のテスト
 * @param projectRoot - Directory to run in / 実行するディレクトリ
 * @param run - Command runner, overridable for tests / テスト用に差し替え可能な実行器
 * @returns Failure flag, passed count and the reason it is missing / 結果
 */
export async function measureTestFile(
  file: string,
  projectRoot: string,
  run: (command: string, cwd: string, timeoutMs: number) => Promise<CmdResult> = (c, cwd) =>
    runTriageTestCommand(c, cwd),
): Promise<MeasuredFileResult> {
  // NOTE: Delegates runner selection to related-tests.ts's buildFileScopedCommand
  // — this used to hardcode `bun test`, so vitest-only projects (e.g.
  // rapitas-frontend) always failed here and were misclassified pre-existing (#859).
  // NOTE: Takes the cross-task heavy slot (task 1553); git calls above do not.
  // Called only after testProject's own test run released its slot — no nesting.
  const command = buildFileScopedCommand(projectRoot, [file]);
  const m = await runMeasuredTest(command, projectRoot, TRIAGE_TEST_TIMEOUT_MS, run);
  const failed = m.res.code !== 0 && m.res.code !== 124;
  const names = {
    ...(m.failedNames ? { failedNames: m.failedNames } : {}),
    ...(m.ambiguousNames ? { ambiguousNames: m.ambiguousNames } : {}),
    ...(m.unnamedUnconfirmed ? { unnamedUnconfirmed: m.unnamedUnconfirmed } : {}),
  };
  if (m.passedCount !== undefined) return { failed, passedCount: m.passedCount, ...names };
  return {
    failed,
    ...names,
    unreadableReason:
      m.unreadableReason ??
      (m.res.code === 124 ? 'the run timed out' : 'no pass count could be read from the report'),
  };
}
