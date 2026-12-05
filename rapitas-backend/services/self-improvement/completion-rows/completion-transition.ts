/**
 * Completion Transition
 *
 * Decides whether a WorkflowTransition row records an actual arrival at
 * `completed`, so every completion aggregate shares one definition.
 * Not responsible for writing transitions or for querying them.
 */

// NOTE: Auto-merge records these two causes as completed→completed, only after
// the task row was really completed (services/workflow/auto-merge-steps/merge-step.ts).
// An allow list on purpose: past hold/rerun rows were also stored as
// completed→completed, and an unknown cause must not count as a completion.
const SELF_TRANSITION_COMPLETION_CAUSES: ReadonlySet<string> = new Set([
  'auto_merged',
  'pr_ci_completed',
]);

/** The WorkflowTransition columns the completion decision reads. */
export interface CompletionTransitionRow {
  fromStatus: string | null;
  toStatus: string | null;
  cause: string | null;
}

/**
 * Whether the row is a real completion. Apply in JavaScript, not in a Prisma
 * `where`: an SQL negation on `fromStatus` would drop rows where it is null.
 *
 * @param row - A transition row. / 遷移行
 * @returns True when the task actually moved to completed. / 実際の完了ならtrue
 */
export function isCompletionTransition(row: CompletionTransitionRow): boolean {
  if (row.toStatus !== 'completed') return false;
  if (row.fromStatus !== 'completed') return true;
  return row.cause !== null && SELF_TRANSITION_COMPLETION_CAUSES.has(row.cause);
}
