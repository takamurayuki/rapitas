/**
 * dependency-refs
 *
 * Reads which other tasks a task's own text makes it wait for: its description
 * and the plan it is following. Does not read the dependency table.
 */

const JA_DEP_RE =
  /(?<![\w/.:-])(?:タスク\s*)?#?(\d{2,6})\s*(?:番)?\s*(?:に依存|の完了後|の後|が完了してから|がマージされてから|のマージ後)/g;
const EN_DEP_RE = /\b(?:depends on|after|blocked by)\s+(?:task\s*)?#(\d{2,6})\b/gi;

/**
 * Task ids a text says it depends on. Only a dependency predicate right after
 * the number counts, so a passing mention (`#1543 で追加した`) is ignored.
 *
 * @param text - Description or plan / 説明や計画
 * @param selfId - The text's own task id (ignored) / 自身のタスクID
 * @returns Unique ids / 依存先ID
 */
export function extractDependencyRefs(text: string | null | undefined, selfId: number): number[] {
  if (!text) return [];
  const out = new Set<number>();
  for (const re of [JA_DEP_RE, EN_DEP_RE]) {
    for (const m of text.matchAll(re)) {
      const id = Number(m[1]);
      if (Number.isSafeInteger(id) && id !== selfId) out.add(id);
    }
  }
  return [...out];
}

// Statuses a task is in only before a plan is written. A plan row that exists there was sent
// back (plan revision, requirement re-plan, research redo) and the planner will replace it.
const BEFORE_PLAN_STATUSES: ReadonlySet<string> = new Set(['draft', 'research_done']);

/**
 * Whether the stored plan is one the task no longer follows.
 *
 * @param workflowStatus - The task's workflow status / タスクのワークフロー状態
 * @returns true when the plan is waiting to be rewritten / 書き直し待ちの計画なら true
 */
export function isPlanSuperseded(workflowStatus: string | null | undefined): boolean {
  return workflowStatus != null && BEFORE_PLAN_STATUSES.has(workflowStatus);
}

/** The text of one task that can name a prerequisite. */
export interface DependencyTextSide {
  taskId: number;
  plan: string | null | undefined;
  description: string | null | undefined;
  /** Omitted = the plan is read (callers that do not know the status). / 省略時は計画を読む */
  workflowStatus?: string | null;
}

/**
 * Task ids the task's text makes it wait for.
 *
 * NOTE: A superseded plan is not read. Task 1957 (2026-12-16) had its plan rejected for saying
 * "1957 を 1958 に依存させる"; that sentence then kept 1957 out of every selection, so the
 * re-plan that would have removed it never ran (1958 itself waits for 1957 in the table).
 *
 * @param side - Description, plan and status of the task / タスクの説明・計画・状態
 * @returns Ids, possibly repeated across the two texts / 依存先ID
 */
export function dependencyRefsOf(side: DependencyTextSide): number[] {
  return [
    ...extractDependencyRefs(side.description, side.taskId),
    ...(isPlanSuperseded(side.workflowStatus) ? [] : extractDependencyRefs(side.plan, side.taskId)),
  ];
}
