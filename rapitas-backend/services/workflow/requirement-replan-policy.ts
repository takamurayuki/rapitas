/**
 * requirement-replan-policy
 *
 * Pure admission rules for a requirement replan; reading and writing state belongs to
 * requirement-replan-decision. A replan is only proposed when an independent reviewer grounds a
 * contradiction between a requirement and the current plan/verify (not because research lacks
 * evidence), and it is then limited three ways: one replan per identical requirement over the
 * task's whole history, no 2nd replan inside the repeat-loop window, and 3 replans per task.
 */
import { REPEAT_LOOP_WINDOW_MS } from './incident-signature-repeat-loop';
import type { ReplanEvidence } from './requirement-replan-evidence';
import type { ReplanVerdict } from './requirement-replan-verdict';

/** Lifecycle admission for a reviewed replan; callers must supply fresh transactional reads. */
export interface ReplanLifecycleSnapshot {
  status: string;
  workflowStatus: string | null;
  updatedAt: Date;
  latestExecutionStatus: string | null;
  latestStopCause: string | null;
  themeStatus: string | null;
  priorReplans: number;
}

/** Fail closed for unavailable/invalid counters, protected states, and stale evaluation. */
export function rejectReplanLifecycle(
  current: ReplanLifecycleSnapshot,
  evaluatedUpdatedAt: Date,
): string | null {
  if (current.updatedAt.getTime() !== evaluatedUpdatedAt.getTime()) return 'stale_task';
  if (current.status !== 'in-progress') return 'protected_task_status';
  if (!['plan_approved', 'in_progress', 'verify_done'].includes(current.workflowStatus ?? '')) {
    return 'protected_workflow_status';
  }
  if (
    ['cancelled', 'canceled', 'canceling', 'cancelling'].includes(
      current.latestExecutionStatus ?? '',
    )
  ) {
    return 'execution_stopped';
  }
  if (current.latestStopCause !== null) return 'stop_not_resumed';
  if (current.themeStatus === 'stopping' || current.themeStatus?.startsWith('paused')) {
    return 'theme_paused';
  }
  if (!Number.isSafeInteger(current.priorReplans) || current.priorReplans < 0)
    return 'invalid_budget';
  if (current.priorReplans >= 3) return 'budget_exhausted';
  return null;
}

/**
 * Reject/hold reasons that are expected state guards, not crashes (#961,
 * #1023, #1041, #1233). Shared by every caller of {@link rejectReplanLifecycle} /
 * `commitReviewedDecision` so a state-guard hold is classified consistently
 * regardless of which call site (status-transition.ts, requirement-replan-commit.ts)
 * surfaces it as an error.
 */
export const EXPECTED_REPLAN_HOLD_REASONS = new Set([
  'budget_exhausted',
  'not_reviewable',
  'stale_task',
  'stale_snapshot',
  'execution_superseded',
  'review_in_progress',
  // NOTE: Operator pause/stop of the theme is an intentional state, not a crash; the HTTP
  // verify-save path surfaced it as a generic Error (500 + two ERROR logs) before this.
  'theme_paused',
]);

/** True when `reason` is a known state-guard hold, not an unexpected failure. */
export function isExpectedReplanHold(reason: string): boolean {
  return EXPECTED_REPLAN_HOLD_REASONS.has(reason);
}

/** A single `requirement_evidence_replan` transition, reduced to its timestamp. */
export interface ReplanTransitionTimestamp {
  createdAtMs: number;
}

/**
 * Early-stop guard for requirement-replan mismatch cycles (task 956).
 *
 * The repeat-loop detector's 60-minute window (see
 * {@link REPEAT_LOOP_WINDOW_MS}) can flag 3 `phase_completed:implementer`
 * transitions before the absolute `priorReplans >= 3` budget in
 * {@link rejectReplanLifecycle} is ever exhausted: task #917's timeline hit 2
 * `requirement_evidence_replan` bounces within the window, each
 * re-authorizing one `phase_completed:implementer` firing, and the THIRD
 * firing crossed the detector's minCount=3 — well before a 3rd replan (the
 * absolute cap) ever ran. This lets the caller stop before that 3rd firing by
 * treating 2 window-local replans as exhausted, one less than the lifetime
 * cap.
 *
 * @param replans - `requirement_evidence_replan` transition timestamps (any order). / 対象タスクの requirement_evidence_replan 遷移時刻一覧
 * @param nowMs - Current time (ms). / 現在時刻
 * @param windowMs - Lookback window (default: the repeat-loop detector's window). / 集計窓
 * @returns true once 2 or more replans occurred within the window. / 窓内2回以上でtrue
 */
export function isRequirementReplanWindowExhausted(
  replans: ReplanTransitionTimestamp[],
  nowMs: number,
  windowMs: number = REPEAT_LOOP_WINDOW_MS,
): boolean {
  const windowStart = nowMs - windowMs;
  const count = replans.filter(
    (r) => r.createdAtMs >= windowStart && r.createdAtMs <= nowMs,
  ).length;
  return count >= 2;
}

/**
 * Production-shaped window guard for the replan about to be committed (task 1198).
 *
 * `commitReviewedDecision` reads `priorReplanRows` BEFORE writing the current
 * `requirement_evidence_replan`, so the rows never include the replan being
 * decided. Feeding them straight to {@link isRequirementReplanWindowExhausted}
 * (threshold 2) therefore only tripped on the 3rd replan — after the 3rd
 * `phase_completed:implementer` had already fired (task #1195). This counts the
 * pending replan itself, so the 2nd replan inside the window is refused.
 *
 * @param priorReplans - Already-committed replan timestamps (excludes the pending one). / コミット済みリプラン時刻（今回分を含まない）
 * @param nowMs - Current time (ms). / 現在時刻
 * @returns true when committing one more replan would make 2+ in the window. / 今回を加えて窓内2回以上ならtrue
 */
export function wouldReplanExhaustWindow(
  priorReplans: ReplanTransitionTimestamp[],
  nowMs: number,
): boolean {
  return isRequirementReplanWindowExhausted([...priorReplans, { createdAtMs: nowMs }], nowMs);
}

/**
 * Whether the requirement behind a mismatch was already replanned for this task (task 2357).
 * A requirement is identified by its source and exact full text, so rewording it makes it new.
 * History is never cut off by time or by a human resume.
 *
 * @param priorRows - Committed `requirement_evidence_replan` rows / コミット済みのリプラン行
 * @param verdict - The verdict about to be applied / 適用しようとしている審査結果
 * @returns true only for a mismatch matching a prior row / 過去行と同じ要件の不一致なら true
 */
export function repeatsReplannedRequirement(
  priorRows: { metadata: string | null }[],
  verdict: ReplanVerdict,
): boolean {
  if (verdict.kind !== 'mismatch') return false;
  const { criterion, criterionSource = 'acceptanceCriteria' } = verdict.evidence;
  return priorRows.some((row) => {
    try {
      const parsed = JSON.parse(row.metadata ?? '{}') as {
        evidence?: Partial<ReplanEvidence>;
      } | null;
      const prior = parsed?.evidence;
      return (
        prior?.criterion === criterion &&
        (prior.criterionSource ?? 'acceptanceCriteria') === criterionSource
      );
    } catch {
      // Unreadable history proves no repeat; the window and lifetime limits still apply.
      return false;
    }
  });
}
