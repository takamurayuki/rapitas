'use client';
/**
 * WorkflowHeaderStatus
 *
 * Everything the workflow card says about its state, beside the card title: the
 * status pill, and the CI-repair hold pill while the task is parked. A post-verify
 * stage cut off midway goes into the status pill's tooltip.
 * Nothing about the state is shown under the title (user request, 2026-12-17);
 * banners there are for approvals only.
 */
import type { ComponentProps } from 'react';
import type { Task } from '@/types';
import WorkflowStatusIndicator from '@/components/workflow/WorkflowStatusIndicator';
import { useVerifyStopText } from '@/components/workflow/VerifyStageNotice';
import type { VerifyStopState } from '@/components/workflow/viewer/verify-review';
import CiRepairHoldBanner from './CiRepairHoldBanner';

type IndicatorProps = Omit<
  ComponentProps<typeof WorkflowStatusIndicator>,
  'hasVerifyStop' | 'extraTitle' | 'taskStatus' | 'workflowMode' | 'size'
>;

/**
 * @param props.taskId - Task shown on the page / 表示中のタスク
 * @param props.task - The loaded task, if any / 読み込み済みのタスク
 * @param props.verifyStop - The post-verify stop the viewer reported / 検証後の停止
 */
export default function WorkflowHeaderStatus({
  taskId,
  task,
  verifyStop,
  ...indicator
}: IndicatorProps & {
  taskId: number;
  task: Task | null | undefined;
  verifyStop: VerifyStopState | null;
}) {
  const stopText = useVerifyStopText(verifyStop);
  return (
    <>
      <WorkflowStatusIndicator
        {...indicator}
        size="sm"
        workflowMode={task?.workflowMode}
        taskStatus={task?.status}
        hasVerifyStop={!!verifyStop}
        extraTitle={stopText}
      />
      <CiRepairHoldBanner taskId={taskId} hold={task?.autoRunCiRepairHold} />
    </>
  );
}
