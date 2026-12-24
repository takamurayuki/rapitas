/**
 * notification-types
 *
 * The `type` values of notifications created through createNotification.
 * Not responsible for how a type is delivered or displayed.
 */

// NOTE: Several notification-generating modules bypass this union entirely by
// calling `prisma.notification.create`/`notify()` directly with a raw string
// type (auto-run-notifications.ts, auto-merge-notify.ts, task-mutations.ts,
// etc. — see research.md #763). This union covers only the types created
// through `createNotification`; it is intentionally not the single source of
// truth for every `Notification.type` value in the DB.
export type NotificationType =
  | 'task_completed'
  | 'task_assigned'
  | 'agent_execution_completed'
  | 'agent_execution_failed'
  | 'agent_execution_resumed'
  | 'approval_requested'
  | 'approval_completed'
  | 'pomodoro_completed'
  | 'schedule_reminder'
  | 'contradiction_detected'
  | 'consolidation_completed'
  | 'daily_report'
  | 'knowledge_extracted'
  | 'worker_health_deviation'
  | 'usage_budget_threshold'
  | 'canary_triggered'
  | 'goal_stalled'
  | 'goal_task_due'
  | 'goal_task_next'
  | 'goal_weekly_review'
  | 'milestone_confirm_requested'
  | 'screen_design_rule_proposal'
  | 'system';
