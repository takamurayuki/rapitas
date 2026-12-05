'use client';
/**
 * useHomeSelection
 *
 * The toolbar's select-all and selection-mode handlers. Not responsible for the
 * bulk operations themselves (useHomeActions).
 */
import type { Task } from '@/types';

interface UseHomeSelectionParams {
  paginatedTasks: Task[];
  selectedTasks: Set<number>;
  setSelectedTasks: (tasks: Set<number>) => void;
  isSelectionMode: boolean;
  setIsSelectionMode: (mode: boolean) => void;
  isTaskExecuting: (taskId: number) => boolean;
}

/**
 * Bulk-selection handlers for the current page of tasks.
 *
 * @param params - Visible tasks and selection state. / 表示中のタスクと選択状態
 * @returns Select-all and mode-toggle handlers. / 全選択と選択モード切替の関数
 */
export function useHomeSelection({
  paginatedTasks,
  selectedTasks,
  setSelectedTasks,
  isSelectionMode,
  setIsSelectionMode,
  isTaskExecuting,
}: UseHomeSelectionParams) {
  const handleSelectAll = () => {
    // Auto-executing tasks are excluded — bulk status change mid-execution
    // could cause the agent to misbehave (see TaskCard's disabled checkbox).
    const selectableTasks = paginatedTasks.filter((t) => !isTaskExecuting(t.id));
    const allSelected = selectedTasks.size === selectableTasks.length && selectableTasks.length > 0;
    if (allSelected) {
      setSelectedTasks(new Set());
      setIsSelectionMode(false);
    } else setSelectedTasks(new Set(selectableTasks.map((t) => t.id)));
  };

  const handleToggleSelectionMode = () => {
    setIsSelectionMode(!isSelectionMode);
    setSelectedTasks(new Set());
  };

  return { handleSelectAll, handleToggleSelectionMode };
}
