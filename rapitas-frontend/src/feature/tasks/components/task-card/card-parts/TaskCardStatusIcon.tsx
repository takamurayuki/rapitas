'use client';

/**
 * TaskCardStatusIcon
 *
 * The task card's status chip, with the running border while an agent executes.
 * Not responsible for the selection-mode checkbox that replaces it.
 */

import { useTranslations } from 'next-intl';
import type { Task } from '@/types';
import BorderSpinner from '@/components/ui/spinner/BorderSpinner';
import { resolveBlockedCauseLabel } from '@/components/workflow/workflow-blocked-cause';
import { renderStatusIcon, statusIconColor } from '@/feature/tasks/config/StatusConfig';
import type { TaskCardHook } from '../useTaskCard';

interface TaskCardStatusIconProps {
  task: Task;
  tc: TaskCardHook;
}

/**
 * Status chip of a task card.
 *
 * @param props - The task and its card state. / タスクとカードの状態
 */
export function TaskCardStatusIcon({ task, tc }: TaskCardStatusIconProps) {
  const tWorkflow = useTranslations('workflow');

  return (
    <div
      className={`relative flex items-center justify-center w-7 h-7 rounded-md ${
        tc.isWaitingForInput ? tc.waitingAmberConfig.color : statusIconColor(tc.currentStatus)
      } ${tc.isWaitingForInput ? tc.waitingAmberConfig.bgColor : tc.currentStatus.bgColor} ${
        tc.executionStatus
          ? ''
          : `border-2 ${(tc.isWaitingForInput
              ? tc.waitingAmberConfig.borderColor
              : tc.currentStatus.borderColor
            ).replace('border-l-', 'border-')}`
      } shrink-0`}
      aria-label={tc.isWaitingForInput ? tc.waitingAmberConfig.label : tc.currentStatus.label}
      // The list endpoint batches the latest WorkflowTransition.cause onto
      // `task.blockedCause` for blocked tasks (one query for the whole
      // list — see attachBlockedCauses on the backend). Fall back to the
      // generic hint when the cause is absent/unrecognized.
      title={
        (task.status as string) === 'blocked'
          ? (resolveBlockedCauseLabel(tWorkflow, task.blockedCause) ??
            tWorkflow('statusIndicator.blockedGenericHint'))
          : undefined
      }
    >
      {(tc.executionStatus === 'running' || tc.executionStatus === 'waiting_for_input') && (
        <BorderSpinner
          shape={32}
          color={tc.executionStatus === 'waiting_for_input' ? '#f59e0b' : '#3b82f6'}
        />
      )}
      {renderStatusIcon(tc.isWaitingForInput ? 'in-progress' : task.status)}
    </div>
  );
}
