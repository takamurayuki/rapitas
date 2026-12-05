'use client';
// TaskCardSubtaskPanel
import { useTranslations } from 'next-intl';
import BorderSpinner from '@/components/ui/spinner/BorderSpinner';
import type { Task } from '@/types';
import SubtaskStatusButtons from '@/feature/tasks/components/status/SubtaskStatusButtons';
import {
  getStatusDisplay,
  renderStatusIcon,
  statusIconColor,
} from '@/feature/tasks/config/StatusConfig';
import { useExecutionStateStore } from '@/stores/execution-state-store';

interface TaskCardSubtaskPanelProps {
  subtasks: Task[];
  onTaskUpdated?: () => void;
  onStatusChange: (subtaskId: number, newStatus: string) => void;
}

/**
 * Inline list of subtasks with status icons and quick-change buttons.
 *
 * @param props - The subtask array and status-change callbacks.
 */
export default function TaskCardSubtaskPanel({
  subtasks,
  onTaskUpdated,
  onStatusChange,
}: TaskCardSubtaskPanelProps) {
  const t = useTranslations('task');
  // Live agent-execution state (GET /tasks/executing polling). The spinner is
  // driven by THIS — actual agent execution — not the in-progress status.
  const executingTasks = useExecutionStateStore((s) => s.executingTasks);
  return (
    <div
      className="border-t border-zinc-200 dark:border-zinc-800 bg-zinc-50/50 dark:bg-indigo-dark-900/50 p-3"
      onClick={(e) => e.stopPropagation()}
    >
      {subtasks.map((subtask, index) => {
        const subtaskStatus = getStatusDisplay(t, subtask.status);
        // A done subtask must never show the running spinner even if a stale
        // execution-state entry lingers (orphaned agentExecution row still
        // returned by /tasks/executing) — trust the persisted terminal status.
        const liveStatus = executingTasks.get(subtask.id)?.status;
        const isExecuting =
          subtask.status !== 'done' &&
          (liveStatus === 'running' || liveStatus === 'waiting_for_input');
        const isFirst = index === 0;
        const isLast = index === subtasks.length - 1;
        const roundedClass =
          isFirst && isLast
            ? 'rounded-md'
            : isFirst
              ? 'rounded-t-md'
              : isLast
                ? 'rounded-b-md'
                : '';
        return (
          <div
            key={subtask.id}
            className={`flex items-center gap-2 p-2 ${roundedClass} transition-colors border-l-2 ${subtaskStatus.borderColor} ${subtaskStatus.bgColor} dark:bg-indigo-dark-900`}
          >
            <div
              className={`relative flex items-center justify-center w-6 h-6 rounded ${statusIconColor(
                subtaskStatus,
              )} ${subtaskStatus.bgColor} border ${subtaskStatus.borderColor.replace('border-l-', 'border-')} shrink-0`}
              aria-label={subtaskStatus.label}
            >
              {/* Spinner only while an agent is actually executing this subtask
                  (not for a manually-set in-progress status). */}
              {isExecuting && <BorderSpinner shape={32} color="#3b82f6" />}
              {renderStatusIcon(subtask.status)}
            </div>
            <span
              className={`flex-1 text-sm ${
                subtask.status === 'done'
                  ? 'line-through text-zinc-500 dark:text-zinc-500'
                  : 'text-zinc-700 dark:text-zinc-300'
              }`}
            >
              {subtask.title}
            </span>
            <SubtaskStatusButtons
              taskId={subtask.id}
              currentStatus={subtask.status}
              onTaskUpdated={onTaskUpdated}
              onStatusChange={onStatusChange}
              size="sm"
            />
          </div>
        );
      })}
    </div>
  );
}
