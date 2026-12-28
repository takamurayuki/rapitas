/**
 * RetroCauseCounts
 *
 * Cause vocabulary of the process retrospective and the pure per-class counting
 * over WorkflowTransition rows. No I/O; bundle construction lives in
 * retro-evidence.ts, which re-exports this module's public names.
 */
import { PR_RETRY_LIGHTWEIGHT_CAUSE } from '../blocked-task-policy';
import type { CauseCounts, RetroTransitionRow } from './retro-types';

/** Critic-gate bounce causes. Source: phase-critic/critic-lessons.ts STREAMS. */
export const CRITIC_CAUSES = [
  'research_critic_failed',
  'research_critic_exhausted',
  'plan_critic_failed',
  'plan_critic_exhausted',
] as const;

/**
 * Repair/rework causes. NOTE: the first 8 mirror outcome-telemetry.ts
 * TROUBLE_CAUSES (keep in sync); the last 2 are the replan family
 * (workflow-orchestrator.ts).
 */
export const REPAIR_CAUSES = [
  'verify_repair',
  'ci_repair',
  'adversarial_review_failed',
  'verify_validation_failed',
  'verify_no_changes',
  'verify_pr_not_created',
  'auto_merge_blocked',
  'log_polluted_rejected',
  'plan_invalid_replan',
  'plan_invalid_replan_exhausted',
] as const;

/**
 * Replan causes, counted separately for the replan_loop lens. Only the
 * plan_invalid_replan pair is also in REPAIR_CAUSES; the two requirement
 * replan causes do not enter repairCount. requirement_replan_budget_exhausted
 * records a stop, but still counts as one replan.
 */
export const REPLAN_CAUSES = [
  'plan_invalid_replan',
  'plan_invalid_replan_exhausted',
  'requirement_evidence_replan',
  'requirement_replan_budget_exhausted',
] as const;

/**
 * PR-creation-recovery causes, counted separately from REPAIR_CAUSES (task
 * 713). NOT a strict subset: verify_pr_not_created is also in REPAIR_CAUSES,
 * but PR_RETRY_LIGHTWEIGHT_CAUSE is not (changing REPAIR_CAUSES/TROUBLE_CAUSES
 * membership is out of scope here — see outcome-telemetry.ts's "keep in sync"
 * note). Both causes already have a bounded, dedicated auto-recovery path
 * (blocked-pr-retry-recovery.ts) and a direct escalation criterion
 * (blocked-task-policy.classifyBlockedExclusion's pr_recovery_exhausted, at
 * MAX_PR_RECOVERY_ATTEMPTS total verify_pr_not_created occurrences) distinct
 * from the content-repair bounce (verify_repair, handled by
 * verify-self-repair.ts). Folding both into a
 * single "repair" count previously made the retro AI mistake a PR-recovery
 * task that later completed normally (task#705) for an ineffective
 * content-repair loop (K-7246) — this counter lets the retro distinguish the
 * two failure patterns instead of conflating them.
 */
export const PR_RECOVERY_CAUSES = ['verify_pr_not_created', PR_RETRY_LIGHTWEIGHT_CAUSE] as const;

/**
 * Abnormal rejection causes. Source: workflow-handlers-files.ts
 * (rejected_resave_blocked / transition_rejected).
 */
export const ANOMALY_CAUSES = ['rejected_resave_blocked', 'transition_rejected'] as const;

/**
 * Whether a row is a critic-follow rejection: a transition_rejected recorded
 * because the state machine correctly refused an in-flight agent's save right
 * after an async critic-gate rollback. Detected deterministically via the
 * metadata correlation key `criticBouncePhase` persisted by the save guard
 * (guards.ts) — no time-window heuristic. Rows with malformed metadata or a
 * missing key return false (fail-open to the legacy anomaly classification;
 * never throws).
 *
 * @param row - One transition row. / 遷移行1件
 * @returns true when the row follows a critic bounce. / 批評追随拒否なら true
 */
export function isCriticFollowRejection(row: RetroTransitionRow): boolean {
  if (row.cause !== 'transition_rejected') return false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(row.metadata || '{}');
  } catch {
    return false;
  }
  if (parsed === null || typeof parsed !== 'object') return false;
  return typeof (parsed as { criticBouncePhase?: unknown }).criticBouncePhase === 'string';
}

/**
 * Count cause-class occurrences plus invariant violations over a task's
 * transitions. Pure — only the plan_invalid_replan pair is counted in both
 * repairCount and replanCount (see REPLAN_CAUSES). PR-recovery causes are
 * counted independently in prRecoveryCount for the repair-effectiveness lens;
 * only verify_pr_not_created also lands in repairCount (see PR_RECOVERY_CAUSES
 * for why it is not a strict repairCount subset). Critic-follow rejections
 * (see isCriticFollowRejection) are counted ONLY in
 * criticFollowRejections — excluded from anomalyCount, because they are the
 * designed self-repair chain, not abnormal causes. invariantCount likewise
 * excludes critic-bounce causes (already in criticRebounds — counting them
 * again misreads a single chain as independent violations, task 620) and
 * critic-follow rejections, leaving only genuine invariant breakage.
 *
 * @param rows - Transition rows (any order). / 遷移行(順不同可)
 * @returns Per-class counters. / cause分類別カウント
 */
export function countCauses(rows: RetroTransitionRow[]): CauseCounts {
  const criticSet = new Set<string>(CRITIC_CAUSES);
  const repairSet = new Set<string>(REPAIR_CAUSES);
  const replanSet = new Set<string>(REPLAN_CAUSES);
  const prRecoverySet = new Set<string>(PR_RECOVERY_CAUSES);
  const anomalySet = new Set<string>(ANOMALY_CAUSES);

  const counts: CauseCounts = {
    criticRebounds: 0,
    repairCount: 0,
    replanCount: 0,
    prRecoveryCount: 0,
    anomalyCount: 0,
    criticFollowRejections: 0,
    invariantCount: 0,
  };
  for (const r of rows) {
    const criticFollow = isCriticFollowRejection(r);
    if (criticSet.has(r.cause)) counts.criticRebounds++;
    if (repairSet.has(r.cause)) counts.repairCount++;
    if (replanSet.has(r.cause)) counts.replanCount++;
    if (prRecoverySet.has(r.cause)) counts.prRecoveryCount++;
    if (criticFollow) counts.criticFollowRejections++;
    if (anomalySet.has(r.cause) && !criticFollow) counts.anomalyCount++;
    if (r.invariantViolation && !criticSet.has(r.cause) && !criticFollow) counts.invariantCount++;
  }
  return counts;
}
