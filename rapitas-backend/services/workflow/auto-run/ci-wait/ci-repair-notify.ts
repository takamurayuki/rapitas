/**
 * ci-repair-notify
 *
 * Reports a task parked for (and resumed after) a CI repair: the cycle log plus
 * one in-app notification per interruption. It does not park or resume anything.
 */
import type { WorkflowQueueItem } from '../../../../generated/prisma-postgres';
import { createLogger } from '../../../../config/logger';
import { buildNotificationI18n } from '../../../communication/notification-i18n';
import { logCycleEvent } from '../../../observability';
import type { ItemClaim } from '../../workflow-runner.types';
import type { RepairYield } from './ci-repair-handoff';

const log = createLogger('ci-repair-notify');

/** A parked queue item together with the repair it made room for. */
export type Parked = {
  repair: WorkflowQueueItem;
  victim: WorkflowQueueItem;
  phase: string;
  transitionId: number;
};

type Notice = {
  type: 'auto_run_ci_repair_parked' | 'auto_run_ci_repair_resumed';
  themeId: number | null;
  taskId: number;
  transitionId: number;
  repairTaskId?: number;
};

/** Stored (ja) copy; the UI re-translates it from the i18n pointer. */
function copyOf({ type, taskId, repairTaskId }: Notice, label: string) {
  const target = `タスク #${taskId}「${label}」`;
  if (type === 'auto_run_ci_repair_parked')
    return {
      key: type,
      title: '自動実行: CI の修正の割り込みで保留しました',
      message: `${target}を、CI の修正タスク #${repairTaskId} の割り込みで保留しました。修正の後に再開します。`,
    };
  const title = '自動実行: 保留していたタスクを再開しました';
  return repairTaskId === undefined
    ? {
        key: `${type}_no_repair`,
        title,
        message: `CI の修正の割り込みで保留していた${target}の実行を再開しました。`,
      }
    : {
        key: type,
        title,
        message: `CI の修正タスク #${repairTaskId} の割り込みで保留していた${target}の実行を再開しました。`,
      };
}

/** Never rejects: a notification problem must not affect parking or resuming. */
async function notify(notice: Notice): Promise<void> {
  const { type, themeId, taskId, transitionId, repairTaskId } = notice;
  try {
    // NOTE: Dynamic imports keep `config` out of the graph of ci-repair-handoff,
    // which the task API imports only to read the hold record.
    const { prisma } = await import('../../../../config');
    const { notifyOnce, taskLabel } = await import('../auto-run-notifications-shared');
    // notifyOnce only looks at unread rows; one interruption must not notify
    // again after the user read it, so match its dedup key against every row.
    const sent = await prisma.notification.findFirst({
      where: {
        type,
        metadata: { contains: `"dedupKey":"${type}:${transitionId}:${taskId}"` },
      },
      select: { id: true },
    });
    if (sent) return;
    const label = await taskLabel(taskId);
    const { key, title, message } = copyOf(notice, label);
    await notifyOnce({
      type,
      themeId,
      taskId,
      title,
      message,
      dedupVariant: String(transitionId),
      i18n: buildNotificationI18n(key, { taskId, taskLabel: label, repairTaskId }),
    });
  } catch (err) {
    log.warn({ err, type, taskId }, 'CI 修正の保留・再開の通知を作成できませんでした');
  }
}

/**
 * Report a committed park. The cycle event is emitted before returning.
 *
 * @param parked - Committed park result. / 確定した保留の内容
 * @returns Settles when the notification is written; never rejects. / 通知の書き込み完了
 */
export function logRepairParked(parked: Parked): Promise<void> {
  const { repair, victim, phase, transitionId } = parked;
  logCycleEvent('task.preempted_for_ci_repair', {
    theme: repair.themeId ?? undefined,
    task: victim.taskId,
    repairItemId: repair.id,
    victimItemId: victim.id,
    phase,
  });
  return notify({
    type: 'auto_run_ci_repair_parked',
    themeId: repair.themeId,
    taskId: victim.taskId,
    transitionId,
    repairTaskId: repair.taskId,
  });
}

/**
 * Report a resume whose hold record has just been consumed.
 *
 * @param resumed - Claim and hold record of the resumed item. / 再開した取得と保留記録
 * @param executionId - Execution that started. / 開始した実行ID
 * @returns Settles when the notification is written; never rejects. / 通知の書き込み完了
 */
export async function reportRepairResumed(
  resumed: { claim: ItemClaim; taskId: number; themeId: number; entry: RepairYield },
  executionId: number,
): Promise<void> {
  const { claim, entry, taskId, themeId } = resumed;
  logCycleEvent('task.resumed_after_ci_repair', {
    theme: themeId,
    task: taskId,
    repairItemId: entry.repairItemId,
    victimItemId: claim.itemId,
    phase: entry.phase,
    executionId,
  });
  let repairTaskId: number | undefined;
  try {
    const { prisma } = await import('../../../../config');
    const repair = await prisma.workflowQueueItem.findUnique({
      where: { id: entry.repairItemId },
      select: { taskId: true },
    });
    repairTaskId = repair?.taskId;
  } catch (err) {
    log.warn({ err, taskId }, '待ち先の CI 修正タスクを確認できませんでした');
  }
  await notify({
    type: 'auto_run_ci_repair_resumed',
    themeId,
    taskId,
    transitionId: entry.transitionId,
    repairTaskId,
  });
}
