/**
 * ci-repair-round / no-diff-recovery / records
 *
 * The `WorkflowTransition` view of no-diff recoveries (task 1659): cause names,
 * per-head and per-task counts, whether a recovery is still held for the merge,
 * and whether CI has not yet answered it. Not responsible for running gh or for
 * deciding which recovery to take (see recovery.ts).
 */
import { prisma } from '../../../../config/database';
import { createLogger } from '../../../../config/logger';
import type { Candidate } from '../../auto-merge-candidates';

const log = createLogger('workflow:ci-no-diff-recovery');

export const CI_NO_DIFF_RERUN_CAUSE = 'ci_no_diff_rerun';
export const CI_NO_DIFF_UPDATE_CAUSE = 'ci_no_diff_update_branch';
/** Every gh call of a reserved recovery was refused. */
export const CI_NO_DIFF_FAILED_CAUSE = 'ci_no_diff_recovery_failed';
/** `source` of the merge hold a recovery writes. */
export const NO_DIFF_RECOVERY_SOURCE = 'ci_no_diff_recovery';
export const MAX_NO_DIFF_RECOVERIES_PER_TASK = 3;
/** After this long the old failure is no longer treated as "not answered yet". */
export const RECOVERY_PENDING_MS = 10 * 60_000;

// NOTE: Literals, not imports: auto-merge-env-rerun / auto-merge-ci-failure import this module,
// and importing them back would be a cycle. records.test pins them to the exported constants.
/** Causes that spend the one re-run a head SHA gets. */
export const RERUN_SPENDING_CAUSES = ['auto_merge_env_failure_rerun', CI_NO_DIFF_RERUN_CAUSE];
/** Causes that spend the one branch update a head SHA gets. */
export const UPDATE_SPENDING_CAUSES = [
  'auto_merge_update_branch_attempted',
  CI_NO_DIFF_UPDATE_CAUSE,
];

const HISTORY_CAUSES = [
  ...RERUN_SPENDING_CAUSES,
  ...UPDATE_SPENDING_CAUSES,
  CI_NO_DIFF_FAILED_CAUSE,
  'ci_repair',
  'verify_awaiting_required_merge',
  'auto_merge_exhausted',
];

/** One transition row as read for the recovery. */
export interface RecoveryRow {
  cause: string;
  metadata: string | null;
  createdAt: Date;
}

/** Parse a row's metadata JSON; unreadable → empty object. */
export function recoveryMeta(row: { metadata: string | null }): Record<string, unknown> {
  if (!row.metadata) return {};
  try {
    const v: unknown = JSON.parse(row.metadata);
    return v && typeof v === 'object' ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/**
 * Read every row a recovery decision depends on.
 *
 * @param taskId - Task id / タスクID
 * @returns Rows, or null when the log cannot be read / 読めなければ null
 */
export async function readRecoveryHistory(taskId: number): Promise<RecoveryRow[] | null> {
  try {
    return await prisma.workflowTransition.findMany({
      where: { taskId, cause: { in: HISTORY_CAUSES } },
      select: { cause: true, metadata: true, createdAt: true },
    });
  } catch (err) {
    log.warn({ err, taskId }, '[ci-no-diff] could not read the recovery history');
    return null;
  }
}

/** Whether one of `causes` was already recorded for this head SHA. */
export function spentForHead(rows: RecoveryRow[], causes: string[], headSha: string): boolean {
  return rows.some((r) => causes.includes(r.cause) && recoveryMeta(r).headSha === headSha);
}

/** Recoveries the task has booked so far (failed attempts included, on purpose). */
export function countTaskRecoveries(rows: RecoveryRow[]): number {
  return rows.filter(
    (r) => r.cause === CI_NO_DIFF_RERUN_CAUSE || r.cause === CI_NO_DIFF_UPDATE_CAUSE,
  ).length;
}

function newest(rows: RecoveryRow[], cause: string): number {
  return rows
    .filter((r) => r.cause === cause)
    .reduce((max, r) => Math.max(max, r.createdAt.getTime()), 0);
}

/**
 * The recovery reserved since the latest `ci_repair` that gh did not refuse.
 *
 * @param rows - Recovery history / 回復の履歴
 * @returns The reservation row, or null / 予約の行、無ければ null
 */
export function roundReservation(rows: RecoveryRow[]): RecoveryRow | null {
  const repairAt = newest(rows, 'ci_repair');
  if (!repairAt) return null;
  const failed = new Set(
    rows.filter((r) => r.cause === CI_NO_DIFF_FAILED_CAUSE).map((r) => recoveryMeta(r).attemptId),
  );
  return (
    rows.find(
      (r) =>
        (r.cause === CI_NO_DIFF_RERUN_CAUSE || r.cause === CI_NO_DIFF_UPDATE_CAUSE) &&
        r.createdAt.getTime() >= repairAt &&
        !failed.has(recoveryMeta(r).attemptId),
    ) ?? null
  );
}

/**
 * Whether a recovery of the latest round was held for the merge and nothing has
 * parked the PR since.
 *
 * @param rows - Recovery history / 回復の履歴
 * @returns True while the recovery hold is still live / 回復の保留が有効なら true
 */
export function hasLiveRecoveryHold(rows: RecoveryRow[]): boolean {
  const repairAt = newest(rows, 'ci_repair');
  if (!repairAt || !roundReservation(rows)) return false;
  const exhaustedAt = newest(rows, 'auto_merge_exhausted');
  return rows.some(
    (r) =>
      r.cause === 'verify_awaiting_required_merge' &&
      recoveryMeta(r).source === NO_DIFF_RECOVERY_SOURCE &&
      r.createdAt.getTime() >= repairAt &&
      r.createdAt.getTime() > exhaustedAt,
  );
}

/**
 * Whether the failure the watcher is looking at predates the latest recovery,
 * i.e. CI has not answered it yet. Acting on it would park the PR although the
 * re-run may still go green. A re-run is told apart by job ids (a new run gets
 * new ones), a branch update by the unchanged head; both give up after
 * {@link RECOVERY_PENDING_MS}.
 *
 * @param c - Auto-merge candidate / 対象候補
 * @param failedChecks - Failing blocking check names / 失敗チェック名
 * @param now - Current epoch ms (injected by tests) / 現在時刻
 * @returns True when the watcher must wait / 待つべきなら true
 */
export async function isRecoveryResultPending(
  c: Pick<Candidate, 'taskId' | 'cwd' | 'prNumber'>,
  failedChecks: string[],
  now: number = Date.now(),
): Promise<boolean> {
  try {
    const row = await prisma.workflowTransition.findFirst({
      where: {
        taskId: c.taskId,
        cause: {
          in: [CI_NO_DIFF_RERUN_CAUSE, CI_NO_DIFF_UPDATE_CAUSE, CI_NO_DIFF_FAILED_CAUSE],
        },
      },
      orderBy: { createdAt: 'desc' },
      select: { cause: true, metadata: true, createdAt: true },
    });
    if (row?.cause !== CI_NO_DIFF_RERUN_CAUSE && row?.cause !== CI_NO_DIFF_UPDATE_CAUSE) {
      return false;
    }
    if (now - row.createdAt.getTime() > RECOVERY_PENDING_MS) return false;
    const meta = recoveryMeta(row);
    // Imported only when a recovery exists, so narrow mocks of the checks module still load.
    const { readHeadSha, readPrChecks } = await import('../../auto-merge-checks');
    const head = await readHeadSha(c.cwd, c.prNumber);
    if (!head || head !== meta.headSha) return false;
    if (row.cause === CI_NO_DIFF_UPDATE_CAUSE) return true;

    const checks = await readPrChecks(c.cwd, c.prNumber);
    const current = (checks ?? []).filter(
      (ch) => ch.bucket === 'fail' && failedChecks.includes(ch.name),
    );
    const known = new Set(Array.isArray(meta.jobIds) ? meta.jobIds : []);
    return current.length > 0 && current.every((ch) => known.has(jobIdOf(ch.link)));
  } catch (err) {
    log.warn({ err, taskId: c.taskId }, '[ci-no-diff] could not tell whether CI has answered');
    return false;
  }
}

/** Actions job id of a check's details URL, or null for a non-Actions link. */
export function jobIdOf(link: string | undefined): string | null {
  return link?.match(/\/actions\/runs\/\d+\/job\/(\d+)/)?.[1] ?? null;
}
