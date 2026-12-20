'use client';
/**
 * CiRepairRoundPanel
 *
 * Maps the loaded task onto the round-close control's props, so TaskWorkflowSection
 * (at its 300-line limit) places the control with one line.
 * Not responsible for the control's behavior, nor for the hold pill (WorkflowHeaderStatus).
 */
import type { Task } from '@/types';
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
    <CiRepairRoundClose
      taskId={taskId}
      status={task?.status}
      workflowStatus={task?.workflowStatus}
      updatedAt={task?.updatedAt}
      hold={task?.autoRunCiRepairHold}
      onClosed={onTaskUpdated}
    />
  );
}
