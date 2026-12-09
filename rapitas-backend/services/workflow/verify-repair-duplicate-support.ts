/**
 * verify-repair-duplicate-support
 *
 * Helpers for verify-repair-duplicate: folding every late reason of one repair
 * into a single instruction text, and the stop guard the normal repair path
 * also applies. It does not write anything.
 */
import type { Prisma } from '../../generated/prisma-postgres';
import { THEME_STOP_INTENT } from '../agents/theme-stop-intent';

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
