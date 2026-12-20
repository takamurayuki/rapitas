/**
 * recheck-planning-active
 *
 * Which running tasks are still before implementation (task 2052), so a planned
 * candidate may start next to them, and the reason that tells their re-check
 * mark apart from a planless companion's. Has no imports, like the static side
 * of recheck-state. Not responsible for reading or writing marks.
 */

/** Mark reason of a task that was still researching when another one was admitted. */
export const PLANNING_ACTIVE_REASON = 'planning_active';

const RESEARCH_WORKFLOW_STATUSES: ReadonlyArray<string> = ['draft', 'research_done'];

/**
 * Whether the task is researching or waiting for its plan, so it writes no code.
 *
 * NOTE: undefined means the row could not be read and must not pass; null means
 * the workflow never started. Lightweight has no plan phase, so its
 * implementer runs at research_done.
 *
 * @param status - Task.workflowStatus / ワークフロー状態
 * @param mode - Task.workflowMode / ワークフローモード
 * @returns True when no code is being written / 調査段階なら true
 */
export function isResearchStage(status: string | null | undefined, mode?: string | null): boolean {
  if (status === undefined) return false;
  if (status === 'research_done' && mode === 'lightweight') return false;
  return status === null || RESEARCH_WORKFLOW_STATUSES.includes(status);
}

/**
 * Whether the implementer has certainly not started: research, or a plan
 * awaiting approval.
 *
 * @param status - Task.workflowStatus / ワークフロー状態
 * @param mode - Task.workflowMode / ワークフローモード
 * @returns True when a mark written now is still read / 実装前なら true
 */
export function isBeforeImplementation(
  status: string | null | undefined,
  mode?: string | null,
): boolean {
  return status === 'plan_created' || isResearchStage(status, mode);
}

/**
 * Whether a pending mark row was written for this reason. Unreadable metadata
 * is an ordinary mark, which is held more strictly.
 *
 * @param metadata - WorkflowTransition.metadata / 印のメタデータ
 * @returns True for a planning_active mark / 該当すれば true
 */
export function isPlanningActiveMark(metadata: string | null | undefined): boolean {
  try {
    const parsed = JSON.parse(metadata ?? 'null') as { reason?: unknown } | null;
    return parsed?.reason === PLANNING_ACTIVE_REASON;
  } catch {
    return false;
  }
}
