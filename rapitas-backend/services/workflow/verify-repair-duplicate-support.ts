/**
 * verify-repair-duplicate-support
 *
 * Helpers for verify-repair-duplicate: folding every late reason of one repair
 * into a single instruction text, and the stop guard the normal repair path
 * also applies. It does not write anything.
 */
import type { Prisma } from '../../generated/prisma-postgres';
import { THEME_STOP_INTENT } from '../agents/theme-stop-intent';
import { NOT_REVIEW_COST_ROW } from '../agents/review-cost-rows';
import type { TaskExecutionFilter } from './auto-run/task-execution-sessions';

/**
 * Fold the reasons of the duplicates already recorded for a repair, then the new
 * one, onto the repair's own reason. Each step keeps only what the text lacks.
 *
 * @param baseReason - Reason stored with the original bounce / 最初の差し戻しの理由
 * @param priorReasons - Reasons of earlier duplicates, oldest first / 先行する重複の理由（古い順）
 * @param reason - Reason of the late verdict / 今回の理由
 * @param compose - Single-step composer / 1段の合成関数
 * @returns Final reason, whether this verdict added text, and how many extras the text holds / 最終の理由・追記の有無・累積数
 */
export function foldDuplicateReasons(
  baseReason: string,
  priorReasons: string[],
  reason: string,
  compose: (base: string, extra: string) => { reason: string; appended: boolean },
): { reason: string; appended: boolean; accumulatedCount: number } {
  let text = baseReason;
  let count = 0;
  for (const prior of priorReasons) {
    const step = compose(text, prior);
    text = step.reason;
    if (step.appended) count += 1;
  }
  const last = compose(text, reason);
  return {
    reason: last.reason,
    appended: last.appended,
    accumulatedCount: count + (last.appended ? 1 : 0),
  };
}

/**
 * Reasons of the duplicates recorded against one base repair, oldest first.
 * Rows whose metadata cannot be read are skipped.
 *
 * @param tx - Transaction client / トランザクション
 * @param taskId - Task id / タスクID
 * @param baseId - Id of the base `verify_repair` transition / 基準の遷移ID
 * @returns Raw reasons / 理由の一覧
 */
export async function readPriorDuplicateReasons(
  tx: Prisma.TransactionClient,
  taskId: number,
  baseId: number,
): Promise<string[]> {
  const rows = await tx.workflowTransition.findMany({
    where: { taskId, cause: 'verify_repair_duplicate', id: { gt: baseId } },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    select: { metadata: true },
  });
  const reasons: string[] = [];
  for (const row of rows) {
    try {
      const meta = JSON.parse(row.metadata ?? '{}') as Record<string, unknown>;
      if (Number(meta.duplicateOf) === baseId && typeof meta.reason === 'string')
        reasons.push(meta.reason);
    } catch {
      // A damaged row must not send every later duplicate down the counting path.
    }
  }
  return reasons;
}

/**
 * True when the normal repair path (`commitVerifyRepair`) would refuse because
 * the execution or theme was stopped.
 *
 * NOTE: Mirrors the stop checks of verify-repair-commit.ts; keep them in step.
 *
 * @param tx - Transaction client / トランザクション
 * @param taskId - Task id / タスクID
 * @param executionId - The latest execution / 最新の実行
 * @returns Whether the repair must not be touched / 触ってはいけないか
 */
export async function isRepairStopped(
  tx: Prisma.TransactionClient,
  taskId: number,
  executionId: number,
): Promise<boolean> {
  const execution = await tx.agentExecution.findUnique({
    where: { id: executionId },
    select: { status: true, startedAt: true },
  });
  if (['canceled', 'cancelled', 'canceling', 'cancelling'].includes(execution?.status ?? ''))
    return true;
  const stop = await tx.workflowTransition.findFirst({
    where: {
      taskId,
      cause: {
        in: [
          THEME_STOP_INTENT,
          'manual_execution_stop_revert',
          'manual_execution_stop_withdraw',
          'auto_run_stop_revert',
        ],
      },
    },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: { createdAt: true },
  });
  if (stop && (!execution?.startedAt || execution.startedAt <= stop.createdAt)) return true;
  const task = await tx.task.findUnique({ where: { id: taskId }, select: { themeId: true } });
  if (task?.themeId == null) return false;
  const theme = await tx.themeAutoRun.findFirst({
    where: { themeId: task.themeId },
    select: { status: true },
  });
  return !!theme && ['stopping', 'paused'].includes(theme.status);
}

/**
 * Whether an implementer has started, is running, or finished since the repair
 * was made. Any sign counts, because a started implementer owns the task and a
 * verdict about the old code must not rewind it.
 *
 * NOTE: Three independent signs, since no single row marks an implementer start:
 * its completion transition, a running/just-started queue item in the implement
 * phase, and an execution created after the repair whose command names the
 * implementer. A verifier that is still running does not trip any of them.
 *
 * @param tx - Transaction client / トランザクション
 * @param taskId - Task id / タスクID
 * @param ofTask - Session filter of the task's executions / タスクの実行の絞り込み
 * @param base - The repair in flight (id and creation time) / 進行中の差し戻し
 * @returns True when an implementer has been active since the repair / 修正後に実装役が動いたか
 */
export async function implementerActiveSince(
  tx: Prisma.TransactionClient,
  taskId: number,
  ofTask: TaskExecutionFilter,
  base: { id: number; createdAt: Date },
): Promise<boolean> {
  const completed = await tx.workflowTransition.findFirst({
    where: {
      taskId,
      id: { gt: base.id },
      cause: { startsWith: 'phase_completed:implementer' },
    },
    select: { id: true },
  });
  if (completed) return true;
  const items = await tx.workflowQueueItem.findMany({
    where: { taskId, currentPhase: 'implement' },
    select: { status: true, startedAt: true },
  });
  if (
    items.some(
      (i) => i.status === 'running' || (i.startedAt != null && i.startedAt >= base.createdAt),
    )
  )
    return true;
  const executions = await tx.agentExecution.findMany({
    where: { ...NOT_REVIEW_COST_ROW, ...ofTask, createdAt: { gte: base.createdAt } },
    select: { command: true },
  });
  return executions.some((e) => /implement/i.test(e.command));
}
