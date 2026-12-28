/**
 * test-triage
 *
 * Classifies test failures as "pre-existing" (existed before the agent's
 * changes) or "new" (agent-introduced) by running failing tests against the
 * merge-base worktree. Used by the verification gate to avoid false-blocking
 * on tests that were already red before the agent touched anything.
 * Also sums the single-file passed counts, so a bulk run that failed but whose
 * files all pass one by one still yields a count (task 1864).
 *
 * Does not modify database state; concern filing is the caller's responsibility.
 */
import { join, relative } from 'path';
import { randomBytes } from 'crypto';
import { removeWorktree } from '../orchestrator/git-operations/worktree/worktree-ops';
import { createLogger } from '../../../config/logger';
import {
  BASELINE_INFRA_ATTEMPTS,
  DEFAULT_RETRY_DELAY_MS,
  clearSetupFailure,
  defaultCreateWorktree,
  defaultSetupWorktree,
  getMainRepoRoot,
  measureTestFile,
  resolveBaseCommit,
  takeSetupFailure,
  type MeasuredFileResult,
} from './test-triage-measured';
import { compareWithBaseline } from './test-triage-baseline';
import { attributeWithoutBaseline, type findAddedTestFiles } from './test-triage-attribution';

// NOTE: Re-exported so existing importers of these names keep working after the split (task 1864).
export {
  SETUP_SCRIPT_TIMEOUT_MS,
  defaultSetupWorktree,
  runTriageTestCommand,
  takeSetupFailure,
  type SetupFailureKind,
} from './test-triage-measured';

const log = createLogger('agents:verification:test-triage');

/**
 * Classifies failing test files into pre-existing vs. new failures by comparing
 * against a baseline set. Pure function — no I/O; the eval-gates harness tests this.
 *
 * @param currentFailing - Test files failing in the agent's worktree / 現行の失敗ファイル
 * @param baselineFailing - Test files failing at merge-base / ベースラインの失敗ファイル
 * @returns Classification result / 分類結果
 */
export function classifyFailures(
  currentFailing: string[],
  baselineFailing: Set<string>,
): { preExisting: string[]; newFailures: string[] } {
  const preExisting = currentFailing.filter((f) => baselineFailing.has(f));
  const newFailures = currentFailing.filter((f) => !baselineFailing.has(f));
  return { preExisting, newFailures };
}
/** Triage outcome; the count fields are set once every passing file was measured. */
export interface TriageResult {
  preExisting: string[];
  newFailures: string[];
  /** Sum of the single-file passed counts of files that passed; undefined when any was unreadable. */
  passedCount?: number;
  /** Why `passedCount` is missing (first unreadable file). */
  unreadableReason?: string;
  /** Failing files that could not be attributed. */
  unattributed?: string[];
  /** Set when `unattributed` comes from disagreeing baseline runs or incomparable names. */
  unattributedReason?: 'baseline-disagreed';
}

/**
 * Injectable dependencies for testing without real git/filesystem operations.
 * All fields are optional; omitting a field uses the real implementation.
 */
export interface TriageRunnerOpts {
  resolveBaseCommitFn?: (workdir: string) => Promise<string | null>;
  getMainRepoRootFn?: (workdir: string) => Promise<string | null>;
  /** Failure-only runner (no count, no comparison mark: never pre-existing); used when `measureFileFn` is absent. */
  isTestFileFailingFn?: (file: string, projectRoot: string) => Promise<boolean>;
  /** Measured single-file runner: failure plus passed count. */
  measureFileFn?: (file: string, projectRoot: string) => Promise<MeasuredFileResult>;
  removeWorktreeFn?: (baseDir: string, path: string, deleteBranch: boolean) => Promise<void>;
  createWorktreeFn?: (mainRepoRoot: string, dir: string, commit: string) => Promise<boolean>;
  setupWorktreeFn?: (dir: string) => Promise<boolean | 'no-manifest'>;
  /** Wait between baseline create/setup retries (ms). Tests pass 0 to skip the wait. */
  retryDelayMs?: number;
  /** Branch the worktree was cut from; decides which files count as added. */
  preferredBaseBranch?: string | null;
  findAddedFilesFn?: typeof findAddedTestFiles;
  /** Receives the files that failed one by one (a null result cannot carry them). */
  onCurrentFailing?: (files: string[]) => void;
}

function sleep(ms: number): Promise<void> {
  return ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve();
}

/** Fresh random baseline dir — a retry never reuses a name that may have left debris. */
function newBaselineDir(mainRepoRoot: string): string {
  return join(mainRepoRoot, '.worktrees', `triage-${randomBytes(4).toString('hex')}`);
}

/**
 * Sums the passed counts of the files that did not fail.
 *
 * @param measured - Results of the passing files / 失敗しなかったファイルの結果
 * @returns Total, or the first unreadable reason / 合計、または読めなかった理由
 */
function sumCounts(
  measured: MeasuredFileResult[],
): Pick<TriageResult, 'passedCount' | 'unreadableReason'> {
  if (measured.length === 0) return {};
  const unreadable = measured.find((m) => m.passedCount === undefined);
  // A failure-only injected runner never tried to measure and gives no reason: make no claim either way.
  if (unreadable) {
    return unreadable.unreadableReason ? { unreadableReason: unreadable.unreadableReason } : {};
  }
  return { passedCount: measured.reduce((s, m) => s + (m.passedCount as number), 0) };
}

/**
 * Classifies failing tests as pre-existing or agent-introduced by running them
 * against the merge-base worktree. A failure is pre-existing only when the same
 * test items fail in two baseline runs (task 2361); a first run that differs means
 * new, a second run that differs means undecided, and so do item names that cannot
 * be compared (failed-item-names.ts). When that comparison is unavailable
 * (infrastructure failure after retries), failing files this change added are still
 * new failures (task 2144); with none the result is null, which the caller must
 * treat as "could not attribute", NOT as "all failures are new" (task 659).
 *
 * Strategy:
 * 1. Run each scoped test individually to determine currentFailing.
 * 2. Create a detached worktree at merge-base and link node_modules (each step
 *    retried once; creation retries under a fresh directory name).
 * 3. Run only the currently-failing files against the baseline, at most twice each.
 * 4. Classify via classifyFailures.
 *
 * @param projectRoot - Nearest package.json dir for running tests / テスト実行ルート
 * @param workdir - Agent's worktree root / エージェントの worktree ルート
 * @param scopedTestFiles - Test files in scope (relative to projectRoot) / スコープ内テスト
 * @param opts - Injectable dependencies for testing / テスト用依存性注入
 * @returns Classification, or null when nothing can be attributed / 分類結果、判定不能時 null
 */
export async function triageTestFailures(
  projectRoot: string,
  workdir: string,
  scopedTestFiles: string[],
  opts?: TriageRunnerOpts,
): Promise<TriageResult | null> {
  if (scopedTestFiles.length === 0) return { preExisting: [], newFailures: [] };

  const resolveBase = opts?.resolveBaseCommitFn ?? resolveBaseCommit;
  const getMainRoot = opts?.getMainRepoRootFn ?? getMainRepoRoot;
  const injectedFailing = opts?.isTestFileFailingFn;
  const measure: NonNullable<TriageRunnerOpts['measureFileFn']> =
    opts?.measureFileFn ??
    (injectedFailing
      ? async (f, root) => ({ failed: await injectedFailing(f, root) })
      : measureTestFile);
  const removeWt = opts?.removeWorktreeFn ?? removeWorktree;
  const createWt = opts?.createWorktreeFn ?? defaultCreateWorktree;
  const setupWt = opts?.setupWorktreeFn ?? defaultSetupWorktree;
  const retryDelayMs = opts?.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;

  // Step 1: determine which scoped files are currently failing (1 file = 1 command)
  const failing = new Map<string, MeasuredFileResult>();
  const passing: MeasuredFileResult[] = [];
  for (const file of scopedTestFiles) {
    const m = await measure(file, projectRoot);
    if (m.failed) failing.set(file, m);
    else passing.push(m);
  }
  const currentFailing = [...failing.keys()];
  if (currentFailing.length === 0) {
    return { preExisting: [], newFailures: [], ...sumCounts(passing) };
  }

  opts?.onCurrentFailing?.(currentFailing);
  log.info({ currentFailing }, 'test-triage: found failing tests, starting baseline comparison');
  const withoutBaseline = () =>
    attributeWithoutBaseline(
      workdir,
      projectRoot,
      currentFailing,
      opts?.preferredBaseBranch,
      opts?.findAddedFilesFn,
    );

  // Step 2: resolve merge-base commit and main repo root
  const baseCommit = await resolveBase(workdir);
  if (!baseCommit) {
    log.warn({ workdir }, 'test-triage: cannot resolve merge-base, triage indeterminate');
    return await withoutBaseline();
  }
  const mainRepoRoot = await getMainRoot(workdir);
  if (!mainRepoRoot) {
    log.warn({ workdir }, 'test-triage: cannot resolve main repo root, triage indeterminate');
    return await withoutBaseline();
  }

  let baselineDir = newBaselineDir(mainRepoRoot);
  let baselineCreated = false;

  try {
    // Step 3: create detached worktree at merge-base (retry under a NEW dir name —
    // a collision with leftover debris under the old name must not repeat).
    for (let attempt = 1; ; attempt++) {
      baselineCreated = await createWt(mainRepoRoot, baselineDir, baseCommit);
      if (baselineCreated) break;
      if (attempt >= BASELINE_INFRA_ATTEMPTS) {
        log.warn(
          { baselineDir, attempts: attempt, ...takeSetupFailure(baselineDir) },
          'test-triage: baseline worktree creation failed after retries, triage indeterminate',
        );
        return await withoutBaseline();
      }
      log.warn(
        { baselineDir, attempt },
        'test-triage: baseline worktree creation failed, retrying',
      );
      await sleep(retryDelayMs);
      baselineDir = newBaselineDir(mainRepoRoot);
    }

    // Step 4: link node_modules via setup-worktree.cjs (same dir on retry — the
    // worktree itself exists; only the link step is being re-run).
    // NOTE: bun install is prohibited in worktrees per CLAUDE.md; setup-worktree.cjs only links.
    // NOTE: Without the script (generated projects) setup delegates to the project
    // bootstrap (task 1161).
    for (let attempt = 1; ; attempt++) {
      const setup = await setupWt(baselineDir);
      if (setup === true) break;
      // A missing manifest is structural — retrying cannot change it.
      if (setup === 'no-manifest') {
        log.info(
          { baselineDir },
          'test-triage: baseline has no project manifest, triage indeterminate',
        );
        return await withoutBaseline();
      }
      if (attempt >= BASELINE_INFRA_ATTEMPTS) {
        log.warn(
          { baselineDir, attempts: attempt, ...takeSetupFailure(baselineDir) },
          'test-triage: baseline setup failed after retries, triage indeterminate',
        );
        return await withoutBaseline();
      }
      log.warn({ baselineDir, attempt }, 'test-triage: baseline setup failed, retrying');
      await sleep(retryDelayMs);
    }

    // The baseline's project root mirrors the current worktree's structure
    const relProjectRoot = relative(workdir, projectRoot);
    const baselineProjectRoot = join(baselineDir, relProjectRoot);

    // Step 5: compare each currently-failing file with the baseline
    const { baselineFailing, unattributed } = await compareWithBaseline(
      failing,
      baselineProjectRoot,
      measure,
    );
    // NOTE: Nothing attributable = same as "no baseline"; empty lists would read as "all passed alone".
    if (unattributed.length === currentFailing.length) return null;

    const decided = currentFailing.filter((f) => !unattributed.includes(f));
    const result = classifyFailures(decided, baselineFailing);
    log.info(
      { preExisting: result.preExisting, newFailures: result.newFailures, unattributed },
      'test-triage: classification complete',
    );
    return {
      ...result,
      ...sumCounts(passing),
      ...(unattributed.length
        ? { unattributed, unattributedReason: 'baseline-disagreed' as const }
        : {}),
    };
  } catch (err) {
    log.warn({ err }, 'test-triage: unexpected error during triage, triage indeterminate');
    return await withoutBaseline();
  } finally {
    clearSetupFailure(baselineDir);
    if (baselineCreated) {
      // NOTE: deleteBranch=false — detached HEAD has no branch to delete.
      await removeWt(mainRepoRoot, baselineDir, false).catch((err: unknown) =>
        log.warn(
          { err, baselineDir },
          'test-triage: failed to remove baseline worktree (non-fatal)',
        ),
      );
    }
  }
}
