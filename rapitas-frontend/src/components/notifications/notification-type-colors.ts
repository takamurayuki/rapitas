/**
 * Notification type colors
 *
 * Color classes for the circular badge behind each notification type's icon.
 * The glyphs themselves are chosen in notification-type-icons.ts.
 */

/** Color classes applied to the icon's circular background, keyed by notification type. */
export const typeColors: Record<string, string> = {
  approval_request: 'bg-violet-100 dark:bg-violet-900/30 text-violet-600 dark:text-violet-400',
  task_created: 'bg-indigo-100 dark:bg-indigo-900/30 text-indigo-600 dark:text-indigo-400',
  task_completed: 'bg-green-100 dark:bg-green-900/30 text-green-600 dark:text-green-400',
  agent_error: 'bg-red-100 dark:bg-red-900/30 text-red-600 dark:text-red-400',
  daily_summary: 'bg-indigo-100 dark:bg-indigo-900/30 text-indigo-600 dark:text-indigo-400',
  pr_review_requested: 'bg-amber-100 dark:bg-amber-900/30 text-amber-600 dark:text-amber-400',
  pr_approved: 'bg-green-100 dark:bg-green-900/30 text-green-600 dark:text-green-400',
  pr_changes_requested: 'bg-orange-100 dark:bg-orange-900/30 text-orange-600 dark:text-orange-400',
  agent_execution_started: 'bg-cyan-100 dark:bg-cyan-900/30 text-cyan-600 dark:text-cyan-400',
  agent_execution_complete: 'bg-green-100 dark:bg-green-900/30 text-green-600 dark:text-green-400',
  github_sync_complete: 'bg-gray-100 dark:bg-gray-900/30 text-gray-600 dark:text-gray-400',
  knowledge_extracted: 'bg-indigo-100 dark:bg-indigo-900/30 text-indigo-600 dark:text-indigo-400',
  knowledge_reminder: 'bg-amber-100 dark:bg-amber-900/30 text-amber-600 dark:text-amber-400',
  goal_reflection_prompt:
    'bg-violet-100 dark:bg-violet-900/30 text-violet-600 dark:text-violet-400',
  worker_health_deviation: 'bg-amber-100 dark:bg-amber-900/30 text-amber-600 dark:text-amber-400',
  usage_budget_threshold: 'bg-amber-100 dark:bg-amber-900/30 text-amber-600 dark:text-amber-400',
  daily_report: 'bg-orange-100 dark:bg-orange-900/30 text-orange-600 dark:text-orange-400',
  auto_run_awaiting_approval:
    'bg-amber-100 dark:bg-amber-900/30 text-amber-600 dark:text-amber-400',
  auto_run_awaiting_answer: 'bg-amber-100 dark:bg-amber-900/30 text-amber-600 dark:text-amber-400',
  auto_run_ci_repair_parked: 'bg-amber-100 dark:bg-amber-900/30 text-amber-600 dark:text-amber-400',
  auto_run_ci_repair_resumed: 'bg-cyan-100 dark:bg-cyan-900/30 text-cyan-600 dark:text-cyan-400',
  auto_run_hang_backstop: 'bg-red-100 dark:bg-red-900/30 text-red-600 dark:text-red-400',
  auto_run_task_skipped: 'bg-gray-100 dark:bg-gray-900/30 text-gray-600 dark:text-gray-400',
  auto_run_task_vanished: 'bg-gray-100 dark:bg-gray-900/30 text-gray-600 dark:text-gray-400',
  auto_run_all_blocked: 'bg-red-100 dark:bg-red-900/30 text-red-600 dark:text-red-400',
  auto_run_stall_released: 'bg-cyan-100 dark:bg-cyan-900/30 text-cyan-600 dark:text-cyan-400',
  auto_run_queue_starved: 'bg-amber-100 dark:bg-amber-900/30 text-amber-600 dark:text-amber-400',
  auto_run_queue_stalled: 'bg-amber-100 dark:bg-amber-900/30 text-amber-600 dark:text-amber-400',
  auto_run_zero_progress: 'bg-amber-100 dark:bg-amber-900/30 text-amber-600 dark:text-amber-400',
  auto_run_resource_hold:
    'bg-orange-100 dark:bg-orange-900/30 text-orange-600 dark:text-orange-400',
  auto_run_all_done: 'bg-green-100 dark:bg-green-900/30 text-green-600 dark:text-green-400',
  auto_run_idle_stopped: 'bg-zinc-100 dark:bg-zinc-800/60 text-zinc-600 dark:text-zinc-300',
  blocked_escalation: 'bg-red-100 dark:bg-red-900/30 text-red-600 dark:text-red-400',
  blocked_escalation_needs_answer: 'bg-red-100 dark:bg-red-900/30 text-red-600 dark:text-red-400',
  auto_merge_success: 'bg-green-100 dark:bg-green-900/30 text-green-600 dark:text-green-400',
  auto_merge_failed: 'bg-red-100 dark:bg-red-900/30 text-red-600 dark:text-red-400',
  auto_merge_timeout: 'bg-amber-100 dark:bg-amber-900/30 text-amber-600 dark:text-amber-400',
  auto_merge_exhausted: 'bg-red-100 dark:bg-red-900/30 text-red-600 dark:text-red-400',
  auto_merge_ci_failed: 'bg-red-100 dark:bg-red-900/30 text-red-600 dark:text-red-400',
  auto_merge_ci_repair: 'bg-cyan-100 dark:bg-cyan-900/30 text-cyan-600 dark:text-cyan-400',
  auto_merge_ci_repair_no_diff:
    'bg-amber-100 dark:bg-amber-900/30 text-amber-600 dark:text-amber-400',
  auto_merge_conflict_filed:
    'bg-orange-100 dark:bg-orange-900/30 text-orange-600 dark:text-orange-400',
  auto_merge_conflict_unresolved: 'bg-red-100 dark:bg-red-900/30 text-red-600 dark:text-red-400',
  base_sync_conflict_unresolved: 'bg-red-100 dark:bg-red-900/30 text-red-600 dark:text-red-400',
  base_sync_reverify_failed: 'bg-red-100 dark:bg-red-900/30 text-red-600 dark:text-red-400',
  duplicate_open_prs: 'bg-amber-100 dark:bg-amber-900/30 text-amber-600 dark:text-amber-400',
  pr_ci_completed: 'bg-green-100 dark:bg-green-900/30 text-green-600 dark:text-green-400',
  auto_pr_created: 'bg-indigo-100 dark:bg-indigo-900/30 text-indigo-600 dark:text-indigo-400',
  auto_pr_merged: 'bg-green-100 dark:bg-green-900/30 text-green-600 dark:text-green-400',
  auto_pr_merge_failed: 'bg-red-100 dark:bg-red-900/30 text-red-600 dark:text-red-400',
  auto_pr_identity_mismatch:
    'bg-orange-100 dark:bg-orange-900/30 text-orange-600 dark:text-orange-400',
  canary_triggered: 'bg-red-100 dark:bg-red-900/30 text-red-600 dark:text-red-400',
  approval_requested: 'bg-violet-100 dark:bg-violet-900/30 text-violet-600 dark:text-violet-400',
  approval_completed: 'bg-green-100 dark:bg-green-900/30 text-green-600 dark:text-green-400',
  agent_execution_completed: 'bg-green-100 dark:bg-green-900/30 text-green-600 dark:text-green-400',
  agent_execution_failed: 'bg-red-100 dark:bg-red-900/30 text-red-600 dark:text-red-400',
  agent_execution_resumed: 'bg-cyan-100 dark:bg-cyan-900/30 text-cyan-600 dark:text-cyan-400',
  task_assigned: 'bg-indigo-100 dark:bg-indigo-900/30 text-indigo-600 dark:text-indigo-400',
  pomodoro_completed: 'bg-red-100 dark:bg-red-900/30 text-red-600 dark:text-red-400',
  schedule_reminder: 'bg-amber-100 dark:bg-amber-900/30 text-amber-600 dark:text-amber-400',
  contradiction_detected:
    'bg-orange-100 dark:bg-orange-900/30 text-orange-600 dark:text-orange-400',
  consolidation_completed:
    'bg-indigo-100 dark:bg-indigo-900/30 text-indigo-600 dark:text-indigo-400',
  // NOTE: slate (not gray) so `system` stays distinguishable from FALLBACK_COLOR.
  system: 'bg-slate-100 dark:bg-slate-900/30 text-slate-600 dark:text-slate-400',
};

/** Fallback color for types with no explicit mapping — neutral, matches the Bell fallback icon. */
export const FALLBACK_COLOR = 'bg-gray-100 dark:bg-gray-900/30 text-gray-500 dark:text-gray-400';
