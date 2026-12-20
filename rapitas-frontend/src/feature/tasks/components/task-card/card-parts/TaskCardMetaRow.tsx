'use client';

/**
 * TaskCardMetaRow
 *
 * The badge row under a task card's title: elapsed time, queue state, subtask
 * progress, workload, date and labels.
 */

import { Tag, Clock } from 'lucide-react';
import { useTranslations } from 'next-intl';
import type { Task } from '@/types';
import { getIconComponent } from '@/components/category/icon-data';
import { getUserLabels } from '@/utils/labels';
import { formatDate } from '@/utils/date';
import type { TaskCardHook } from '../useTaskCard';
import TaskCardSubtaskProgress from '../TaskCardSubtaskProgress';
import TaskCardAutoRunQueueBadge from '../TaskCardAutoRunQueueBadge';
import TaskCardSupervisorPickBadge from '../TaskCardSupervisorPickBadge';
import { TaskIdChip } from '../../task-id/TaskIdChip';

interface TaskCardMetaRowProps {
  task: Task;
  tc: TaskCardHook;
}

/**
 * Meta row of a task card.
 *
 * @param props - The task and its card state. / タスクとカードの状態
 */
export function TaskCardMetaRow({ task, tc }: TaskCardMetaRowProps) {
  const t = useTranslations('task');
  // The supervisor pick has its own named badge; counting it here showed a bare tag icon.
  const userLabels = getUserLabels(task.labels);

  return (
    // Subtask progress + meta badges
    // NOTE: flex-wrap + min-w-0 で狭幅時にバッジを折返し、横スクロールを防ぐ
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-zinc-500 dark:text-zinc-400 min-w-0">
      {/* NOTE: The ID leads this secondary row, not the title, so titles stay left-aligned and read first. */}
      <TaskIdChip id={task.id} className="-ml-1" />
      {/* NOTE: Compared as string — the Status type has no 'cancelled'. In this row
          (not the status chip) so it survives selection mode. */}
      {(task.status as string) === 'cancelled' && (
        <span className="shrink-0 whitespace-nowrap rounded border border-zinc-500 bg-zinc-100 px-1.5 font-semibold text-zinc-700 dark:bg-zinc-800 dark:text-zinc-300">
          {t('statusCancelled')}
        </span>
      )}
      {/* Elapsed time for a running/waiting agent — the #1 operator blind
          spot: a spinner alone doesn't say whether an agent has been
          stuck for 30s or 30min. */}
      {tc.executionElapsed && (
        <span
          className={`inline-flex items-center gap-1 shrink-0 rounded-full border px-1.5 py-0.5 font-medium ${
            tc.isWaitingForInput
              ? 'border-amber-300 dark:border-amber-600 text-amber-600 dark:text-amber-400'
              : 'border-blue-300 dark:border-blue-600 text-blue-600 dark:text-blue-400'
          }`}
          title={t('taskCard.elapsedTimeTooltip')}
        >
          <Clock className="w-3 h-3" aria-hidden="true" />
          <span>
            {tc.isWaitingForInput ? t('taskCard.waitingForInputLabel') : t('taskCard.runningLabel')}
          </span>
          <span>{tc.executionElapsed}</span>
        </span>
      )}
      <TaskCardAutoRunQueueBadge task={task} isExecuting={Boolean(tc.executionElapsed)} />
      <TaskCardSupervisorPickBadge labels={task.labels} status={task.status} />
      {tc.localSubtasks.length > 0 && (
        <TaskCardSubtaskProgress
          subtasks={tc.localSubtasks}
          expanded={tc.expandedSubtasks}
          onToggle={() => tc.setExpandedSubtasks(!tc.expandedSubtasks)}
          label={t('subtasks')}
        />
      )}

      {/* 工数バッジ — サブタスク行と同じオレンジのピル (Clock + Xh)。 */}
      {task.estimatedHours != null && (
        <span
          className="inline-flex items-center gap-0.5 text-[10px] px-1.5 py-0.5 rounded-full bg-orange-100 text-orange-700 dark:bg-orange-900/50 dark:text-orange-300 shrink-0"
          title={t('compactTaskDetailCard.workloadLabel')}
        >
          <Clock className="w-2.5 h-2.5" aria-hidden="true" />
          {task.estimatedHours}h
        </span>
      )}

      {task.createdAt && (
        <>
          <span className="text-zinc-300 dark:text-zinc-700">•</span>
          <span className="shrink-0">{formatDate(task.createdAt)}</span>
        </>
      )}

      {task.taskLabels && task.taskLabels.length > 0 ? (
        <>
          <span className="text-zinc-300 dark:text-zinc-700">•</span>
          <span className="flex items-center gap-1 shrink-0 flex-wrap">
            {task.taskLabels.slice(0, 3).map((tl) => {
              if (!tl.label) return null;
              const IconComponent = getIconComponent(tl.label.icon || '') || Tag;
              return (
                <span
                  key={tl.id}
                  className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded text-[10px] font-medium"
                  style={{
                    backgroundColor: `${tl.label.color}20`,
                    color: tl.label.color,
                  }}
                  title={tl.label.name}
                >
                  <IconComponent className="w-2.5 h-2.5" />
                  {tl.label.name}
                </span>
              );
            })}
            {task.taskLabels.length > 3 && (
              <span className="text-zinc-500 dark:text-zinc-400 text-[10px]">
                +{task.taskLabels.length - 3}
              </span>
            )}
          </span>
        </>
      ) : userLabels.length > 0 ? (
        <>
          <span className="text-zinc-300 dark:text-zinc-700">•</span>
          <span className="inline-flex items-center gap-0.5 shrink-0">
            <Tag className="w-3 h-3" />
            {userLabels.length}
          </span>
        </>
      ) : null}
    </div>
  );
}
