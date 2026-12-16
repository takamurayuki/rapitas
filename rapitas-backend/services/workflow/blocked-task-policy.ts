/**
 * blocked-task-policy
 *
 * Single source of truth for blocked-task self-heal thresholds and the pure
 * exclusion classifier shared by the requeue (blind retry) and escalation
 * passes. Not responsible for any DB access or side effects — keeping both
 * passes on the same constants/classification prevents them from drifting
 * apart and double-handling (or double-skipping) the same task.
 */

import {
  MAX_BLOCKED_RETRY,
  BLOCKED_RETRY_SETTLE_MS,
  MAX_ORPHAN_REQUEUE_AGE_MS,
  BLOCKED_REESCALATION_INTERVAL_MS,
  VERIFY_NON_CONVERGENCE_CAUSE,
  PR_RETRY_LIGHTWEIGHT_CAUSE,
  VERIFY_REPAIR_LIFETIME_CAUSE,
  MAX_VERIFY_REPAIR_LIFETIME,
  MAX_PR_RECOVERY_ATTEMPTS,
  DEFAULT_VERIFY_REPAIR_LIMIT,
  DEFAULT_MAX_CI_REPAIRS,
  HUMAN_ADVANCED_WORKFLOW_STATUSES,
  EXPLICIT_RESUME_CAUSES,
  VERIFICATION_UNVERIFIABLE_HOLD_CAUSE,
  MANUAL_CORRECTION_PENDING_CAUSE,
  ORPHAN_REQUEUE_EXHAUSTED_CAUSE,
  BLOCKED_RETRY_HANDOFF_CAUSE,
  BLOCKED_RETRY_REDISPATCH_CAUSE,
  MAX_RETRY_REDISPATCH,
  RETRY_REDISPATCH_GRACE_MS,
} from './blocked-task-causes';

// NOTE: Re-exported so the many existing importers (and mock.module users) keep their paths.
export {
  MAX_BLOCKED_RETRY,
  BLOCKED_RETRY_SETTLE_MS,
  MAX_ORPHAN_REQUEUE_AGE_MS,
  BLOCKED_REESCALATION_INTERVAL_MS,
  VERIFY_NON_CONVERGENCE_CAUSE,
  PR_RETRY_LIGHTWEIGHT_CAUSE,
  VERIFY_REPAIR_LIFETIME_CAUSE,
  MAX_VERIFY_REPAIR_LIFETIME,
  MAX_PR_RECOVERY_ATTEMPTS,
  DEFAULT_VERIFY_REPAIR_LIMIT,
  DEFAULT_MAX_CI_REPAIRS,
  HUMAN_ADVANCED_WORKFLOW_STATUSES,
  EXPLICIT_RESUME_CAUSES,
  VERIFICATION_UNVERIFIABLE_HOLD_CAUSE,
  MANUAL_CORRECTION_PENDING_CAUSE,
  ORPHAN_REQUEUE_EXHAUSTED_CAUSE,
  BLOCKED_RETRY_HANDOFF_CAUSE,
  BLOCKED_RETRY_REDISPATCH_CAUSE,
  MAX_RETRY_REDISPATCH,
  RETRY_REDISPATCH_GRACE_MS,
};

/** Reason a blocked task is excluded from the blind auto-retry. */
export type BlockedExclusionReason =
  | 'awaiting_question'
  | 'verification_unverifiable'
  | 'verify_no_convergence'
  | 'verify_many_rounds'
  | 'manual_correction_pending'
  | 'abandoned_old'
  | 'verify_repair_exhausted'
  | 'retry_cap_exhausted'
  | 'pr_recovery_exhausted';

/** Classification of a blocked task: retryable, or an exclusion reason. */
export type BlockedClassification = BlockedExclusionReason | 'retryable';

/** Input facts for {@link classifyBlockedExclusion}. */
export interface BlockedClassificationInput {
  workflowStatus: string | null;
  /** Time since the task row last moved (ms). / 最終更新からの経過時間 */
  ageMs: number;
  /** verify_repair transitions since the last manual retry. / 修復回数 */
  repairs: number;
  verifyRepairLimit: number;
  /** blocked_auto_retry transitions so far. / 自動再試行回数 */
  attempts: number;
  /**
   * True when a VERIFY_NON_CONVERGENCE_CAUSE transition exists in the current
   * repair window — the task was cut off for repeating the same acceptance
   * criterion, so blind retry would just replay the non-converging loop.
   * / 非収束打ち切り済みか
   */
  nonConverged?: boolean;
  /**
   * True when a VERIFICATION_UNVERIFIABLE_HOLD_CAUSE transition exists in the
   * current repair window — the gate could not verify (infrastructure), so a
   * blind retry cannot change the verdict. / 検証不能による保留中か
   */
  unverifiableHeld?: boolean;
  /**
   * True when a MANUAL_CORRECTION_PENDING_CAUSE transition exists in the
   * current window (since the last explicit human retry) — a human/system
   * already determined the task's PR did not land, so a blind retry would
   * either discard that determination or race the follow-up task it spawned
   * (task 873/948). / 未着地PRの手動是正が保留中か
   */
  manualCorrectionPending?: boolean;
  /**
   * Total `verify_pr_not_created` transitions ever recorded for the task
   * (unwindowed — a full reset discards the implementation but the PR-creation
   * failure pattern persists, task 713). Drives the `pr_recovery_exhausted`
   * classification independently of `attempts`. / PR作成失敗の累計回数
   */
  prNotCreatedCount?: number;
  /**
   * Reasons an approved, unexpired resume condition releases (task 1290). A
   * released reason's exclusion is skipped; absent = classification unchanged.
   * / 承認済み再開条件で解除される理由
   */
  resumeReleases?: readonly BlockedExclusionReason[];
}

/**
 * Resolve the verify→implement repair budget from user settings, matching
 * verify-self-repair's resolveMaxRepairs (default 2, positive numbers only).
 *
 * @param settings - UserSettings row (or null when unavailable). / 設定行
 * @returns The effective repair limit. / 有効な修復上限
 */
export function resolveVerifyRepairLimit(
  settings: { verifyRepairLimit?: number | null } | null,
): number {
  return typeof settings?.verifyRepairLimit === 'number' && settings.verifyRepairLimit > 0
    ? settings.verifyRepairLimit
    : DEFAULT_VERIFY_REPAIR_LIMIT;
}

/**
 * Classify why a blocked task is excluded from blind auto-retry (or that it is
 * retryable). Must stay logically equivalent to requeueBlockedTasks' skip
 * conditions — escalation uses this to pick up exactly the tasks retry leaves
 * behind, so a drift here double-escalates tasks retry is about to handle.
 *
 * @param input - Task facts. / 判定材料
 * @returns Exclusion reason, or 'retryable' when the blind retry applies. / 分類結果
 */
export function classifyBlockedExclusion(input: BlockedClassificationInput): BlockedClassification {
  // Order matters: a paused question ALWAYS wins (never blind-retry it,
  // whatever its age/budget), then age (an ancient task is out of the retry
  // query entirely), then the budget/cap exclusions retry itself applies.
  if (input.workflowStatus === 'awaiting_question') return 'awaiting_question';
  // An unverifiable hold is an infrastructure state: no reset changes it, so
  // it is never blind-retried whatever the budget says (a manual retry or a
  // verification re-run is the way back in).
  if (input.unverifiableHeld) return 'verification_unverifiable';
  // Non-convergence beats age/budget: the cutoff already established that
  // re-running cannot help (same criterion never progressed), whatever the
  // remaining retry budget says.
  const released = (r: BlockedExclusionReason) => input.resumeReleases?.includes(r) ?? false;
  if (input.nonConverged && !released('verify_no_convergence')) return 'verify_no_convergence';
  // A manual correction already established the task's PR did not land —
  // this is a decisive determination, not an age/budget concern, so it is
  // checked before either (mirrors unverifiableHeld/nonConverged's priority).
  if (input.manualCorrectionPending) return 'manual_correction_pending';
  if (input.ageMs > MAX_ORPHAN_REQUEUE_AGE_MS) return 'abandoned_old';
  if (input.repairs >= input.verifyRepairLimit && !released('verify_repair_exhausted')) {
    return 'verify_repair_exhausted';
  }
  // Checked before the generic retry cap (task 713): a task blocked purely by
  // repeated PR-creation failures is classified by that specific failure mode
  // — see MAX_PR_RECOVERY_ATTEMPTS — rather than the coincidentally-aligned
  // generic budget below, which drifts if MAX_BLOCKED_RETRY ever changes.
  if (
    (input.prNotCreatedCount ?? 0) >= MAX_PR_RECOVERY_ATTEMPTS &&
    !released('pr_recovery_exhausted')
  ) {
    return 'pr_recovery_exhausted';
  }
  if (input.attempts >= MAX_BLOCKED_RETRY && !released('retry_cap_exhausted')) {
    return 'retry_cap_exhausted';
  }
  return 'retryable';
}
