/**
 * ci-wait-notifications
 *
 * The one user-facing notification of the CI-wait flow (task 1554): a running
 * task was asked to yield its slot so a red-CI repair runs first. Slot release,
 * parallel admission and resume stay cycle-log only (see plan: they happen on
 * every PR and would be noise).
 */
import { buildNotificationI18n } from '../../../communication/notification-i18n';
import { notifyOnce, taskLabel } from '../auto-run-notifications-shared';

/** Notification type stored in Notification.type. */
export const CI_REPAIR_PREEMPTED_TYPE = 'auto_run_ci_repair_preempted';

/**
 * Tell the user a task is stepping aside for a CI repair. Deduplicated per
 * task by notifyOnce, so one preemption yields one notification.
 *
 * @param themeId - Theme / テーマID
 * @param taskId - Task asked to yield / 中断されるタスク
 * @param repairTaskId - Task whose CI repair runs first / 修正を先に動かすタスク
 */
export async function notifyCiRepairPreempted(
  themeId: number,
  taskId: number,
  repairTaskId: number,
): Promise<void> {
  const [taskTitle, repairTitle] = await Promise.all([taskLabel(taskId), taskLabel(repairTaskId)]);
  await notifyOnce({
    type: CI_REPAIR_PREEMPTED_TYPE,
    themeId,
    taskId,
    title: '自動実行: CI 修正のためタスクを中断します',
    message: `「${repairTitle}」の CI が失敗したため、修正を先に動かします。「${taskTitle}」は今のフェーズの区切りで中断し、修正後に同じフェーズから再開します。作業ツリーの変更はそのまま残ります。`,
    i18n: buildNotificationI18n(CI_REPAIR_PREEMPTED_TYPE, { taskTitle, repairTitle }),
  });
}
