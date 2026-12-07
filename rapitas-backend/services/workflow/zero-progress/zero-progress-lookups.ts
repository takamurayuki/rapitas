/**
 * zero-progress-lookups
 *
 * Read-only lookups the zero-progress detector consults for one task: latest
 * execution, overlap-hold age and settled workflow. Not responsible for
 * deciding whether to alarm.
 */
import { prisma } from '../../../config/database';
import { isTaskTerminalForQueue } from '../queue-terminal-task-guard';
import { NOT_REVIEW_COST_ROW } from '../../agents/review-cost-rows';
import { taskExecutionFilter } from '../auto-run/task-execution-sessions';

/**
 * The task's most recent execution, for alarm diagnosis only.
 *
 * NOTE: Added after the 2026-10-06 20:18Z alarm, whose log could not tell "never ran"
 * from "ran, then stopped". Any lookup failure yields null — it must never block the alarm.
 *
 * @param taskId - Task under evaluation. / 評価対象タスク
 * @returns Latest execution's createdAt and status, or null. / 直近の実行、無い/取得失敗なら null
 */
export async function lastExecutionOf(
  taskId: number,
): Promise<{ createdAt: Date; status: string } | null> {
  try {
    // NOTE: Session ids first — the relation filter scanned AgentExecution on SQLite.
    const ofTask = await taskExecutionFilter(prisma, taskId);
    if (!ofTask) return null;
    return await prisma.agentExecution.findFirst({
      where: { ...NOT_REVIEW_COST_ROW, ...ofTask },
      orderBy: { createdAt: 'desc' },
      select: { createdAt: true, status: true },
    });
  } catch {
    return null;
  }
}

/**
 * The task's overlap-hold age while it is still inside the hold ceiling.
 *
 * Fails toward ALERTING: if either lookup throws, the caller treats the task as
 * not held and the zero-progress alarm proceeds.
 *
 * @param taskId - Task under evaluation. / 評価対象タスク
 * @param nowMs - Current time (ms). / 現在時刻
 * @returns Hold age in ms, or null when not held or past the ceiling. / 保留経過ms、非保留/上限超なら null
 */
export async function overlapHoldWithinCeiling(
  taskId: number,
  nowMs: number,
): Promise<number | null> {
  try {
    const { overlapHoldAgeMs } = await import('../workflow-orchestrator-overlap-guard');
    const held = overlapHoldAgeMs(taskId, nowMs);
    if (held == null) return null;
    const { getMergeBarrierMaxHoldMs } =
      await import('../../scheduling/merge-barrier/merge-barrier');
    return held < getMergeBarrierMaxHoldMs() ? held : null;
  } catch {
    return null;
  }
}

/**
 * Whether the task has finished its workflow (terminal, or verify_done awaiting merge).
 * Mirrors `workflowSettled` in auto-run-active-decision.ts.
 *
 * Fails toward ALERTING: a lookup failure or missing row is "not settled".
 *
 * @param taskId - Task under evaluation. / 評価対象タスク
 * @returns true only on positive evidence of a settled workflow. / 完了待ちと確認できた場合のみ true
 */
export async function isWorkflowSettled(taskId: number): Promise<boolean> {
  try {
    const task = await prisma.task.findUnique({
      where: { id: taskId },
      select: { status: true, workflowStatus: true },
    });
    return isTaskTerminalForQueue(task) || task?.workflowStatus === 'verify_done';
  } catch {
    return false;
  }
}
