'use client';
// TaskCard
import React, { useState, memo } from 'react';
import type { Task, Status } from '@/types';
import TaskStatusChange from '@/feature/tasks/components/status/TaskStatusChange';
import PriorityIcon from '@/feature/tasks/components/priority/PriorityIcon';
import { getStatusDisplay, renderStatusIcon } from '@/feature/tasks/config/StatusConfig';
import { Repeat, RefreshCw, Lock, History } from 'lucide-react';
import { API_BASE_URL } from '@/utils/api';
import { useToast } from '@/components/ui/toast/ToastContainer';
import { ModernCheckbox } from '@/components/ui/ModernCheckbox';
import { useTranslations } from 'next-intl';
import { useTaskCard } from './task-card/useTaskCard';
import TaskCardContextMenu from './task-card/TaskCardContextMenu';
import TaskCardSubtaskPanel from './task-card/TaskCardSubtaskPanel';
import TaskCardAutoRunToggle from './task-card/TaskCardAutoRunToggle';
import { TaskCardMetaRow, TaskCardStatusIcon } from './task-card/card-parts';
import { TaskIdChip } from './task-id/TaskIdChip';
import styles from './TaskCard.module.css';

interface TaskCardProps {
  task: Task;
  isSelected?: boolean;
  isSelectionMode?: boolean;
  onTaskClick: (taskId: number) => void;
  onStatusChange: (taskId: number, status: Status, cardElement?: HTMLElement) => void;
  onToggleSelect?: (taskId: number) => void;
  onTaskUpdated?: () => void;
  onOpenInPage?: (taskId: number) => void;
}

const TaskCard = memo(function TaskCard({
  task,
  isSelected = false,
  isSelectionMode = false,
  onTaskClick,
  onStatusChange,
  onToggleSelect,
  onTaskUpdated,
  onOpenInPage,
}: TaskCardProps) {
  const t = useTranslations('task');
  const { showToast } = useToast();

  const tc = useTaskCard(task, onStatusChange, onTaskUpdated, onTaskClick);

  // NOTE: The frontend Status type only covers todo/in-progress/done, but the
  // backend also parks tasks as 'blocked' (auto-run skip) / 'failed' — compare
  // as string until the type catches up.
  const isRetryable = (task.status as string) === 'blocked' || (task.status as string) === 'failed';
  const [isRetrying, setIsRetrying] = useState(false);
  const handleRetry = async (e: React.MouseEvent) => {
    e.stopPropagation();
    if (isRetrying) return;
    setIsRetrying(true);
    try {
      const res = await fetch(`${API_BASE_URL}/tasks/${task.id}/retry`, { method: 'POST' });
      if (res.ok) {
        await onTaskUpdated?.();
      } else {
        showToast(t('taskCard.retryFailed'), 'error');
      }
    } catch {
      showToast(t('taskCard.retryFailed'), 'error');
    } finally {
      setIsRetrying(false);
    }
  };

  return (
    <div
      ref={tc.cardRef}
      data-task-card
      onMouseEnter={tc.handleMouseEnter}
      className={`${styles.card} group relative z-0 w-full min-w-0 rounded-lg border-l-4 border-t border-r border-b ${
        isSelected
          ? 'bg-indigo-50 dark:bg-indigo-900/20 border-indigo-400 dark:border-indigo-600 ring-1 ring-indigo-500/40 dark:ring-indigo-400/40'
          : `${tc.cardBorderColor} border-zinc-200 dark:border-zinc-800 ${tc.cardBgColor} shadow-[0_2px_0_0_#e4e4e7] dark:shadow-[0_2px_0_0_#27272a]`
      } ${!isSelected ? styles.interactive : ''} ${
        tc.executionClasses?.borderColor === 'blue'
          ? 'ai-glow-blue'
          : tc.executionClasses?.borderColor === 'amber'
            ? 'ai-glow-amber'
            : ''
      }`}
    >
      {/* Main row */}
      <div
        className="relative z-10 flex items-center gap-3 px-3 py-2.5 min-w-0 cursor-pointer hover:bg-zinc-50/50 dark:hover:bg-zinc-800/20 rounded-t-lg"
        onClick={() => {
          if (isSelectionMode && onToggleSelect) {
            // Auto-executing tasks are excluded from bulk selection — an
            // unintended bulk status change mid-execution could cause the
            // agent to misbehave (see ModernCheckbox's disabled state below).
            if (tc.executionStatus) return;
            onToggleSelect(task.id);
          } else {
            onTaskClick(task.id);
          }
        }}
        onContextMenu={(e) => {
          e.preventDefault();
          if (!isSelectionMode) {
            tc.setContextMenuPosition({ x: e.clientX, y: e.clientY });
            tc.setShowContextMenu(true);
          }
        }}
      >
        {/* Status icon / checkbox */}
        {isSelectionMode ? (
          <ModernCheckbox
            checked={isSelected || false}
            onChange={() => onToggleSelect?.(task.id)}
            onClick={(e) => e.stopPropagation()}
            className="mr-1"
            aria-label={`${t('select')} ${task.title}`}
            disabled={Boolean(tc.executionStatus)}
            title={t('taskCard.executingCannotSelect')}
          />
        ) : (
          <TaskCardStatusIcon task={task} tc={tc} />
        )}

        {/* Title + meta */}
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2 mb-1 min-w-0">
            <div className="flex items-center gap-1 flex-1 min-w-0 overflow-hidden">
              <TaskIdChip id={task.id} className="text-xs" />
              <h3
                className={`font-medium text-zinc-900 dark:text-zinc-50 line-clamp-2 break-all sm:line-clamp-none sm:truncate text-sm min-w-0${
                  onOpenInPage && !isSelectionMode
                    ? ' hover:underline hover:text-blue-600 dark:hover:text-blue-400'
                    : ''
                }`}
                title={task.title}
                onClick={
                  onOpenInPage && !isSelectionMode
                    ? (e) => {
                        // Stop the row's onClick so the slide panel doesn't open too.
                        e.stopPropagation();
                        onOpenInPage(task.id);
                      }
                    : undefined
                }
              >
                {task.title}
              </h3>
              <PriorityIcon priority={task.priority} size="md" />

              {task.isProtected && (
                <span title={t('taskCard.protectedBadge')}>
                  <Lock size={14} className="text-amber-500 dark:text-amber-400 shrink-0" />
                </span>
              )}

              {task.isRecurring && (
                <span title={t('taskCard.recurringBadge')}>
                  <Repeat size={14} className="text-indigo-500 dark:text-indigo-400 shrink-0" />
                </span>
              )}

              {task.sourceTaskId && (
                <span
                  className="text-zinc-500 dark:text-zinc-500 shrink-0"
                  title={t('taskCard.generatedFromRecurrenceBadge')}
                >
                  <History size={14} aria-hidden="true" />
                </span>
              )}
            </div>
          </div>

          <TaskCardMetaRow task={task} tc={tc} />
        </div>

        {/* Status change buttons
            NOTE: shrink-0 でタイトル列に侵食されないよう固定領域として確保 */}
        {!isSelectionMode && (
          <div
            className="flex items-center gap-1 pl-3 self-stretch shrink-0"
            onClick={(e) => e.stopPropagation()}
            onPointerDown={(e) => e.stopPropagation()}
            onMouseDown={(e) => e.stopPropagation()}
            onTouchStart={(e) => e.stopPropagation()}
          >
            {/* Blocked/failed recovery: one click returns the task to 'todo' so
                auto-run selection picks it up again — previously the only way
                out was manually editing the status. */}
            {isRetryable && (
              <button
                onClick={handleRetry}
                disabled={isRetrying}
                title={t('taskCard.retryTooltip')}
                aria-label={t('taskCard.retryAriaLabel')}
                className="w-7 h-7 rounded-md flex items-center justify-center text-rose-500 dark:text-rose-400 hover:text-rose-700 dark:hover:text-rose-300 hover:bg-rose-50 dark:hover:bg-rose-900/30 transition-all duration-200 ease-out hover:scale-110 disabled:opacity-50"
              >
                <RefreshCw
                  className={`w-4 h-4 ${isRetrying ? 'animate-spin' : ''}`}
                  aria-hidden="true"
                />
              </button>
            )}
            {/* Auto-run only ever runs on a development theme with a working
                directory set (see theme-auto-run.ts's own gate) — showing the
                toggle on every other theme offered a control with no effect. */}
            {task.theme?.isDevelopment && task.theme?.workingDirectory && (
              <TaskCardAutoRunToggle task={task} onTaskUpdated={onTaskUpdated} />
            )}
            {['todo', 'in-progress', 'done'].map((status) => {
              // NOTE: Amber override applied to in-progress button when task is waiting_for_input
              const baseConfig = getStatusDisplay(t, status);
              const config =
                tc.isWaitingForInput && status === 'in-progress'
                  ? { ...baseConfig, ...tc.waitingAmberConfig }
                  : baseConfig;
              return (
                <TaskStatusChange
                  key={status}
                  status={status}
                  currentStatus={task.status}
                  config={config}
                  renderIcon={renderStatusIcon}
                  onClick={(s: string) =>
                    onStatusChange(task.id, s as Status, tc.cardRef.current || undefined)
                  }
                  size="md"
                />
              );
            })}
          </div>
        )}
      </div>

      {/* Context menu */}
      {tc.showContextMenu && (
        <TaskCardContextMenu
          menuRef={tc.contextMenuRef}
          position={tc.contextMenuPosition}
          onEdit={() => {
            onTaskClick(task.id);
            tc.setShowContextMenu(false);
          }}
          onDuplicate={tc.duplicateTask}
          onDelete={tc.deleteTask}
        />
      )}

      {/* Expanded subtask panel */}
      {tc.expandedSubtasks && tc.localSubtasks.length > 0 && (
        <TaskCardSubtaskPanel
          subtasks={tc.localSubtasks}
          onTaskUpdated={onTaskUpdated}
          onStatusChange={tc.handleSubtaskStatusChange}
        />
      )}
    </div>
  );
});

export default TaskCard;
