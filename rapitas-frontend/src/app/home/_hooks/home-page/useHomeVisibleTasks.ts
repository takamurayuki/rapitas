'use client';
/**
 * useHomeVisibleTasks
 *
 * Derives what the home list shows: filtered, sorted and paginated tasks plus
 * their counts. Not responsible for loading data or holding filter state.
 */
import { useMemo } from 'react';
import type { Category, Priority, Task, Theme } from '@/types';
import { useFilteredTasks } from '@/hooks/task/useFilteredTasks';
import { useTaskSorting } from '@/hooks/task/useTaskSorting';

interface UseHomeVisibleTasksParams {
  tasks: Task[];
  filter: string;
  categoryFilter: number | null;
  themeFilter: number | null;
  priorityFilter: Priority | null;
  labelFilter: number | null;
  searchQuery: string;
  themes: Theme[];
  categories: Category[];
  appMode: string;
  sortBy: 'createdAt' | 'priority' | 'title' | 'dueDate';
  sortOrder: 'asc' | 'desc';
  currentPage: number;
  itemsPerPage: number;
}

/**
 * Whether the task is a top-level task created today.
 *
 * NOTE: Module-level on purpose — useHomeActions depends on a stable reference.
 *
 * @param task - Task to check. / 判定するタスク
 * @returns True for today's parent tasks. / 今日作成した親タスクなら true
 */
export function isTodayTask(task?: Task | null): boolean {
  if (!task || task.parentId) return false;
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const taskDate = new Date(task.createdAt);
  taskDate.setHours(0, 0, 0, 0);
  return taskDate.getTime() === today.getTime();
}

/**
 * Filtered, sorted and paginated view of the task cache.
 *
 * @param params - Tasks, filters, sort and page state. / タスクと絞り込み・並べ替え・ページ状態
 * @returns Derived lists and counts. / 派生した一覧と件数
 */
export function useHomeVisibleTasks({
  tasks,
  filter,
  categoryFilter,
  themeFilter,
  priorityFilter,
  labelFilter,
  searchQuery,
  themes,
  categories,
  appMode,
  sortBy,
  sortOrder,
  currentPage,
  itemsPerPage,
}: UseHomeVisibleTasksParams) {
  const { filteredTasks, statusCounts, todayTasksCounts } = useFilteredTasks({
    tasks,
    filter,
    categoryFilter,
    themeFilter,
    priorityFilter,
    labelFilter,
    searchQuery,
    themes,
  });
  const sortedTasks = useTaskSorting({
    tasks: filteredTasks,
    sortBy,
    sortOrder,
  });

  const totalPages = Math.ceil(sortedTasks.length / itemsPerPage);
  const paginatedTasks = sortedTasks.slice(
    (currentPage - 1) * itemsPerPage,
    currentPage * itemsPerPage,
  );

  const orderedIds = useMemo(() => sortedTasks.map((task) => task.id), [sortedTasks]);

  const visibleCategories = useMemo(() => {
    return categories.filter((cat) => {
      if (appMode === 'all') return true;
      if (cat.mode === 'both') return true;
      return cat.mode === appMode;
    });
  }, [categories, appMode]);

  const themesInCategoryCount = useMemo(
    () => themes.filter((t) => t.categoryId === categoryFilter).length,
    [themes, categoryFilter],
  );

  return {
    statusCounts,
    sortedTasks,
    completedTasksCount: todayTasksCounts.completed,
    totalTasksCount: todayTasksCounts.total,
    totalPages,
    paginatedTasks,
    orderedIds,
    visibleCategories,
    themesInCategoryCount,
  };
}
