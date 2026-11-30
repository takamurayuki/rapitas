'use client';
/**
 * useHomeData
 *
 * The home page's store access, incremental task fetch and initial load. Not
 * responsible for filtering or sorting what was loaded.
 */
import { useCallback } from 'react';
import { useTaskAutoSync } from '@/hooks/task/useTaskAutoSync';
import { useTaskCacheStore } from '@/stores/task-cache-store';
import { useFilterDataStore } from '@/stores/filter-data-store';
import { useHomeInit } from '../useHomeInit';

/**
 * Task cache and filter data used by the home page.
 *
 * @returns Store values and `fetchTasks`. / ストアの値と再取得関数
 */
export function useHomeData() {
  const tasks = useTaskCacheStore((s) => s.tasks);
  const taskCacheInitialized = useTaskCacheStore((s) => s.initialized);
  const taskCacheLoading = useTaskCacheStore((s) => s.loading);
  // Initialization also finishes on fetch failure; readiness requires successful data.
  const taskDataReady = useTaskCacheStore(
    (s) => s.initialized && s.lastFetchedAt !== null && !s.loading && !s.lastError,
  );
  const fetchAllTasks = useTaskCacheStore((s) => s.fetchAll);
  const fetchTaskUpdates = useTaskCacheStore((s) => s.fetchUpdates);

  const {
    categories,
    themes,
    isLoading: filtersLoading,
    error: filtersError,
    isInitialized: filtersInitialized,
    initializeData: initializeFilterData,
    refreshData: refreshFilterData,
    shouldBackgroundRefresh,
    backgroundRefresh,
  } = useFilterDataStore();

  // fetchTasks: incremental after first load, full fetch otherwise
  const fetchTasks = useCallback(async () => {
    if (taskCacheInitialized) {
      await fetchTaskUpdates();
    } else {
      await fetchAllTasks();
    }
  }, [taskCacheInitialized, fetchTaskUpdates, fetchAllTasks]);

  return {
    tasks,
    taskCacheInitialized,
    taskCacheLoading,
    taskDataReady,
    fetchAllTasks,
    fetchTaskUpdates,
    fetchTasks,
    categories,
    themes,
    filtersLoading,
    filtersError,
    filtersInitialized,
    initializeFilterData,
    refreshFilterData,
    shouldBackgroundRefresh,
    backgroundRefresh,
  };
}

/**
 * Starts the periodic task sync and the one-time initial load.
 *
 * NOTE: Kept apart from useHomeData so the page can register these effects after
 * the label effects, preserving the original effect order.
 *
 * @param params - Same parameters as useHomeInit. / useHomeInit と同じ引数
 */
export function useHomeBootstrap(params: Parameters<typeof useHomeInit>[0]): void {
  // NOTE: skipDuringExecution was previously true, but auto-run keeps some
  // task executing almost continuously, which silently disabled every sync
  // trigger (interval/focus/visibility/restore) for the whole session — a
  // just-completed task's stale badges (e.g. "次に着手" surviving past
  // completion) then never self-corrected without a full reload. The fetch
  // is already silent + an incremental diff, so letting it run during an
  // execution costs nothing visible.
  useTaskAutoSync({
    enabled: true,
    interval: 30000,
    silent: true,
  });

  useHomeInit(params);
}
