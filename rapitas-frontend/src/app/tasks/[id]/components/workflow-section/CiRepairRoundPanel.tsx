'use client';
/**
 * CiRepairRoundPanel
 *
 * Places the CI-repair hold banner and the round-close control side by side, so
 * TaskWorkflowSection (already at its 300-line limit) swaps one line for one line.
 * Not responsible for either part's behavior.
 */
import type { Task } from '@/types';
import CiRepairHoldBanner from './CiRepairHoldBanner';
import CiRepairRoundClose from './CiRepairRoundClose';

/**
 * @param props.taskId - Task shown on the page / 表示中のタスク
 * @param props.task - The loaded task, if any / 読み込み済みのタスク
 * @param props.onTaskUpdated - Called after a round was closed / 回を閉じた後の通知
 */
export default function CiRepairRoundPanel({
  taskId,
  task,
  onTaskUpdated,
}: {
  taskId: number;
  task: Task | null | undefined;
  onTaskUpdated?: () => void;
}) {
  return (
    <>
      <CiRepairHoldBanner taskId={taskId} hold={task?.autoRunCiRepairHold} />
      <CiRepairRoundClose
        taskId={taskId}
        status={task?.status}
        workflowStatus={task?.workflowStatus}
        updatedAt={task?.updatedAt}
        hold={task?.autoRunCiRepairHold}
        onClosed={onTaskUpdated}
      />
    </>
  );
}
