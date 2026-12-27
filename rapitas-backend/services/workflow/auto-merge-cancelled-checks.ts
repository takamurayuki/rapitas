/**
 * auto-merge-cancelled-checks
 *
 * Handles the case where a BLOCKING auto-merge check is `cancelled` rather than
 * genuinely failed: re-runs the workflow (bounded per head SHA) instead of
 * bouncing the task to ci_repair, and waits while the run is still unfinished.
 * A run whose cancelled jobs ran no step is re-run only on its first attempt.
 * Checks that can no longer be re-run are settled by cancelled-jobs (a job that
 * never ran a step is not a code failure). NOT responsible for real CI failures
 * — those stay with auto-merge-ci-failure — nor for deciding the aggregate check
 * state (auto-merge-checks owns that).
 *
 * Why this exists: evaluateAutoMergeChecks folds bucket 'cancel' into 'fail',
 * so a cancelled run sent the implementer after a diff that was never broken.
 * Observed on task 1145 (2026-10-07): the ubuntu build hung, the run was
 * cancelled, and the task bounced ci_repair attempt=1 with
 * cat=CI:Build (ubuntu-latest). A cancellation says nothing about the code — it
 * is a superseded push, a manual stop, or a timeout-minutes kill — and
 * ci_repair has nothing to fix, so it burns an implementer run and converges on
 * `ci_repair_no_diff`. Re-running is the response that can actually clear it.
 */
import { exec } from 'node:child_process';
import { promisify } from 'node:util';
import { prisma } from '../../config/database';
import { createLogger } from '../../config/logger';
import { recordTransition } from './transition-recorder';
import { ghPath, readHeadSha } from './auto-merge-checks';
import type { PrCheck } from './auto-merge-checks';
import type { Candidate } from './auto-merge-candidates';
import { readHoldStatus } from './auto-merge-steps/hold-status';
import { settleUnrerunnable } from './cancelled-jobs';
import { classifyCancelledJobs } from './cancelled-jobs/job-steps';
import { readRunState, RUN_UNFINISHED_STDERR } from './auto-merge-transient-setup';

const execAsync = promisify(exec);
const log = createLogger('workflow:auto-merge-cancelled-checks');

/** WorkflowTransition.cause recording one rerun of cancelled checks. */
export const CANCELLED_RERUN_CAUSE = 'auto_merge_cancelled_rerun';

// NOTE: RUN_UNFINISHED_STDERR moved to auto-merge-transient-setup so both rerun
// paths read a refusal the same way.

/**
 * Reruns allowed per head SHA before the cancelled jobs are inspected instead.
 * Two is enough to clear a one-off infrastructure cancellation; a third
 * identical cancellation is a signal worth surfacing, not retrying forever.
 */
export const MAX_CANCELLED_RERUNS = 2;

/**
 * Split a PR's blocking checks into the genuinely failed and the merely cancelled.
 *
 * @param checks - All checks reported for the PR. / PRの全チェック
 * @param blocking - Names that gate the merge. / マージをゲートするチェック名
 * @returns The red blocking checks, partitioned by cause. / 原因別に分けた赤チェック
 */
export function splitRedChecks(
  checks: PrCheck[],
  blocking: Set<string>,
): { failed: PrCheck[]; cancelled: PrCheck[] } {
  const red = checks.filter(
    (c) => blocking.has(c.name) && (c.bucket === 'fail' || c.bucket === 'cancel'),
  );
  return {
    failed: red.filter((c) => c.bucket === 'fail'),
    cancelled: red.filter((c) => c.bucket === 'cancel'),
  };
}

/**
 * Distinct GitHub Actions run ids behind the given checks' details URLs.
 *
 * Several cancelled checks usually belong to ONE run (a matrix job), and
 * `gh run rerun` works per run, so the ids are de-duplicated. Links that are
 * not Actions run URLs (external CI apps) carry nothing we can rerun.
 *
 * @param checks - Checks whose details URLs should be mined. / 対象チェック
 * @returns Run ids in first-seen order. / 重複排除した run id
 */
export function rerunRunIdsFromChecks(checks: PrCheck[]): string[] {
  const ids: string[] = [];
  for (const c of checks) {
    const runId = c.link?.match(/\/actions\/runs\/(\d+)/)?.[1];
    if (runId && !ids.includes(runId)) ids.push(runId);
  }
  return ids;
}

/**
 * How many reruns have already been recorded for this head SHA.
 * FAIL OPEN on a DB error (reads as zero): like the update-branch attempt
 * counter this bounds a cheap, idempotent gh call, not a spend budget.
 */
async function rerunsSpentFor(taskId: number, headSha: string): Promise<number> {
  const rows = await prisma.workflowTransition
    .findMany({
      where: { taskId, cause: CANCELLED_RERUN_CAUSE },
      select: { metadata: true },
    })
    .catch(() => []);
  return rows.filter((r) => {
    if (!r.metadata) return false;
    try {
      const parsed = JSON.parse(r.metadata) as { headSha?: unknown };
      return parsed.headSha === headSha;
    } catch {
      return false;
    }
  }).length;
}

/**
 * The runs that may be re-run, judged run by run. A run whose cancelled jobs
 * never ran a step (no runner) gets one re-run, counted by its attempt; a run
 * where a job ran a step stays under the per-head budget.
 *
 * @returns The allowed runs (one that cannot be judged is left out), or null
 *   when some run cannot be judged and no run had a job that ran a step. /
 *   再実行してよい run。手順が走った run が無く判定できない run があれば null
 */
async function rerunnableRunIds(
  cwd: string,
  cancelled: PrCheck[],
  runIds: string[],
): Promise<string[] | null> {
  const { ran, unreadable } = await classifyCancelledJobs(cwd, cancelled);
  // NOTE: per run — a step-ran job in one run must not re-run another run that
  // already had its one re-run, nor may an unreadable run hold it back.
  const ranRuns = new Set(rerunRunIdsFromChecks(ran));
  const unreadRuns = new Set(rerunRunIdsFromChecks(unreadable));
  const allowed: string[] = [];
  let undetermined = false;
  for (const runId of runIds) {
    if (!ranRuns.has(runId)) {
      const attempt = unreadRuns.has(runId) ? null : (await readRunState(cwd, runId))?.attempt;
      // Without the attempt a second re-run cannot be ruled out.
      if (attempt == null) undetermined = true;
      if (attempt !== 1) continue;
    }
    allowed.push(runId);
  }
  return undetermined && ranRuns.size === 0 ? null : allowed;
}

/**
 * Re-run the workflows behind cancelled blocking checks instead of bouncing.
 *
 * Waits (returns null) while a run is unfinished — `gh run rerun` refuses it,
 * and treating that refusal as a CI failure exhausted task 1672. When the
 * per-head-SHA budget is spent or gh refuses every rerun, the jobs' steps
 * decide between the failure path and waiting for a human.
 *
 * @param c - The auto-merge candidate whose checks were cancelled. / 対象候補
 * @param cancelled - The cancelled blocking checks. / キャンセルされたチェック
 * @param pending - Blocking checks still running. / 実行中の必須の検査
 * @returns null when handled (re-run or waiting), otherwise the checks to hand
 *   to the normal failure path. / 処理済みなら null、それ以外は失敗経路に渡す検査
 */
export async function handleCancelledChecks(
  c: Candidate,
  cancelled: PrCheck[],
  pending: PrCheck[] = [],
): Promise<PrCheck[] | null> {
  const runIds = rerunRunIdsFromChecks(cancelled);
  if (runIds.length === 0) return cancelled;

  // Before the budget check: an unfinished run must not reach the failure path.
  // The budget is per head, so wait for all runs rather than re-run a subset.
  const unfinished = rerunRunIdsFromChecks(pending).filter((id) => runIds.includes(id));
  if (unfinished.length > 0) {
    log.info(
      { taskId: c.taskId, prNumber: c.prNumber, runIds: unfinished },
      '[auto-merge] Cancelled checks belong to a run still in progress — waiting',
    );
    return null;
  }

  const headSha = (await readHeadSha(c.cwd, c.prNumber)) ?? 'unknown';
  const spent = await rerunsSpentFor(c.taskId, headSha);
  if (spent >= MAX_CANCELLED_RERUNS) {
    log.info(
      { taskId: c.taskId, prNumber: c.prNumber, headSha, spent },
      '[auto-merge] Cancelled checks persisted past the rerun budget',
    );
    return settleUnrerunnable(c, cancelled);
  }

  const targets = await rerunnableRunIds(c.cwd, cancelled, runIds);
  if (targets === null) return null;
  if (targets.length === 0) return settleUnrerunnable(c, cancelled);

  const rerun: string[] = [];
  let stillRunning = false;
  for (const runId of targets) {
    try {
      // --failed re-runs only the cancelled/failed jobs, so a passing matrix
      // leg is not paid for twice.
      await execAsync(`${ghPath()} run rerun ${runId} --failed`, { cwd: c.cwd, encoding: 'utf8' });
      rerun.push(runId);
    } catch (err) {
      const stderr = (err as { stderr?: string }).stderr ?? '';
      if (RUN_UNFINISHED_STDERR.test(stderr)) stillRunning = true;
      log.warn(
        { err, stderr, taskId: c.taskId, runId },
        '[auto-merge] Failed to rerun a cancelled run',
      );
    }
  }
  if (rerun.length === 0) return stillRunning ? null : settleUnrerunnable(c, cancelled);

  const status = await readHoldStatus(c.taskId);
  await recordTransition({
    taskId: c.taskId,
    fromStatus: status,
    toStatus: status,
    actor: 'system',
    cause: CANCELLED_RERUN_CAUSE,
    phase: 'verify',
    metadata: {
      headSha,
      prNumber: c.prNumber,
      attempt: spent + 1,
      runIds: rerun,
      cancelledChecks: cancelled.map((ch) => ch.name),
    },
  });
  log.info(
    { taskId: c.taskId, prNumber: c.prNumber, headSha, runIds: rerun, attempt: spent + 1 },
    '[auto-merge] Blocking checks were cancelled, not failed — re-ran the workflow instead of bouncing ci_repair',
  );
  return null;
}
