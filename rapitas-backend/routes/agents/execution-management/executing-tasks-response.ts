/**
 * ExecutingTasksResponse
 *
 * Shapes one GET /tasks/executing response row from an already-filtered
 * AgentExecution row. Not responsible for choosing which rows to show —
 * executing-tasks-filter.ts owns that.
 */

/** Minimal shape of a filtered execution row this mapper reads. */
export interface ExecutingResponseSource {
  id: number;
  status: string;
  startedAt: Date | null;
  question: string | null;
  /** AskUserQuestion options etc.; stored as a JSON string in the DB. */
  questionDetails?: unknown;
  session: { id: number; createdAt: Date; config: { taskId: number } };
}

/**
 * Turns the stored questionDetails back into an object for the response.
 *
 * @param raw - DB value (JSON string, or an already-parsed object) / DB の値
 * @returns The parsed object, or null when absent / unparsable / not an object / 解析結果または null
 */
function parseQuestionDetails(raw: unknown): Record<string, unknown> | null {
  if (raw == null || raw === '') return null;
  let value: unknown = raw;
  if (typeof raw === 'string') {
    // NOTE: Same try/catch parse as status-route.ts — a malformed row must not
    // break the whole list (polled every 5 s by the mobile approvals page).
    try {
      value = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/**
 * Builds the response row for one executing execution.
 *
 * @param execution - Filtered execution row / 表示対象の実行行
 * @param parentById - taskId → parentId of the executing tasks / 実行中タスクの親ID
 * @param activeMsByTask - taskId → finished active ms / タスクごとの完了分の累積実働
 * @returns Response row for the executing-tasks list / 実行中一覧の応答1行
 */
export function toExecutingTaskResponse(
  execution: ExecutingResponseSource,
  parentById: Map<number, number | null>,
  activeMsByTask: Map<number, number>,
) {
  const taskId = execution.session.config.taskId;
  const waiting = execution.status === 'waiting_for_input';
  return {
    executionId: execution.id,
    sessionId: execution.session.id,
    taskId,
    parentId: parentById.get(taskId) ?? null,
    executionStatus: execution.status,
    startedAt: execution.startedAt,
    // The whole session's start (spans every phase) — see status-route.ts's
    // identical field for why the elapsed-time display must anchor here,
    // not on this row's own startedAt (which resets every new phase).
    sessionStartedAt: execution.session.createdAt,
    // Sum of (completedAt - startedAt) over the task's FINISHED executions
    // (phase / re-run / repair loops included; the live row is excluded —
    // its share is the FE tick from startedAt).
    activeTimeMs: activeMsByTask.get(taskId) ?? 0,
    // NOTE: Only a waiting_for_input row has a question someone can answer.
    // A running row may still carry the previous turn's text until the
    // continuation clears it, so it is never surfaced. The key is always
    // present; null also covers timeout-handler waits that have no question.
    question: waiting ? (execution.question ?? null) : null,
    // Options for answering from the list (mobile approvals page); gated the
    // same way as question so a running row never shows a stale turn's choices.
    questionDetails: waiting ? parseQuestionDetails(execution.questionDetails) : null,
  };
}
