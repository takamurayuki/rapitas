'use client';
// HomeClientPage
import React, { useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import type { Theme, UserSettings } from '@/types';
import TaskSlidePanel from '@/feature/tasks/components/detail/TaskSlidePanel';
import { useExecutingTasksPolling } from '@/hooks/task/useExecutingTasksPolling';
import { useAppModeStore } from '@/stores/app-mode-store';
import { useExecutionStateStore } from '@/stores/execution-state-store';
import { useTaskCompletionAnimation } from '@/feature/tasks/components/completion/TaskCompletionAnimation';
import { useDebounce } from '@/hooks/common/useDebounce';
import { requireAuth } from '@/contexts/AuthContext';

import { useHomeState } from '../_hooks/useHomeState';
import { useThemeScroll } from '../_hooks/useThemeScroll';
import { useHomeActions } from '../_hooks/useHomeActions';
import { useHomeKeyboard } from '../_hooks/useHomeKeyboard';
import { useHomeSyncEffects } from '../_hooks/useHomeSyncEffects';
import { useHomeFilterHidden } from '../_hooks/useHomeFilterHidden';
import { useRevealTaskInList } from '../_hooks/useRevealTaskInList';
import {
  isTodayTask,
  useHomeBootstrap,
  useHomeData,
  useHomeLabels,
  useHomeSelection,
  useHomeTaskPanel,
  useHomeVisibleTasks,
} from '../_hooks/home-page';
import { HomePageControls } from './home-page';
import { HomeTaskList } from './HomeTaskList';

function HomeClientPage() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const searchQuery = searchParams.get('search') || '';
  const debouncedSearchQuery = useDebounce(searchQuery, 300);
  const appMode = useAppModeStore((state) => state.mode);

  // NOTE: The hooks below register effects; keep their call order (labels,
  // sync/init, ..., sync effects, keyboard, panel restore, polling).
  const {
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
  } = useHomeData();

  // --- Local UI state ---
  const state = useHomeState();
  const {
    filter,
    categoryFilter,
    setCategoryFilter,
    themeFilter,
    setThemeFilter,
    priorityFilter,
    labelFilter,
    setLabelFilter,
    currentPage,
    setCurrentPage,
    itemsPerPage,
    setItemsPerPage,
    selectedTaskId,
    setSelectedTaskId,
    isPanelOpen,
    setIsPanelOpen,
    selectedTasks,
    setSelectedTasks,
    isSelectionMode,
    setIsSelectionMode,
    progressRingRef,
  } = state;
  // Lifted here so the toolbar can merge the hidden filter into its band.
  const [filterHidden, setFilterHidden] = useHomeFilterHidden();

  const [defaultTheme, setDefaultTheme] = useState<Theme | null>(null);
  const [globalSettings, setGlobalSettings] = useState<UserSettings | null>(null);

  const filterLabels = useHomeLabels({
    themes,
    themeFilter,
    categoryFilter,
    labelFilter,
    setLabelFilter,
  });

  useHomeBootstrap({
    taskCacheInitialized,
    fetchAllTasks,
    fetchTaskUpdates,
    initializeFilterData,
    categoryFilter,
    categories,
    setCategoryFilter,
    setGlobalSettings,
  });

  const {
    statusCounts,
    sortedTasks,
    completedTasksCount,
    totalTasksCount,
    totalPages,
    paginatedTasks,
    orderedIds,
    visibleCategories,
    themesInCategoryCount,
  } = useHomeVisibleTasks({
    tasks,
    filter,
    categoryFilter,
    themeFilter,
    priorityFilter,
    labelFilter,
    searchQuery: debouncedSearchQuery,
    themes,
    categories,
    appMode,
    sortBy: state.sortBy,
    sortOrder: state.sortOrder,
    currentPage,
    itemsPerPage,
  });

  const themeScroll = useThemeScroll([themes, categoryFilter]);

  const { triggerTaskCompletion } = useTaskCompletionAnimation(
    totalTasksCount,
    completedTasksCount,
    progressRingRef as React.RefObject<HTMLDivElement>,
  );

  const { updateStatus, toggleTaskSelection, bulkUpdateStatus, bulkDelete } = useHomeActions({
    tasks,
    themes,
    categoryFilter,
    isSelectionMode,
    selectedTasks,
    setSelectedTasks,
    setIsSelectionMode,
    triggerTaskCompletion,
    isTodayTask,
    fetchTasks,
  });

  const revealTask = useRevealTaskInList({ orderedIds, itemsPerPage, setCurrentPage });

  useHomeSyncEffects({
    filter,
    categoryFilter,
    themeFilter,
    priorityFilter,
    labelFilter,
    searchQuery,
    themes,
    visibleCategories,
    setCategoryFilter,
    setThemeFilter,
    setDefaultTheme,
    currentPage,
    totalPages,
    setCurrentPage,
    shouldBackgroundRefresh,
    backgroundRefresh,
  });

  useHomeKeyboard({
    isSelectionMode,
    themeFilter,
    defaultThemeId: defaultTheme?.id,
    setIsSelectionMode,
    setSelectedTasks,
  });

  const { setTaskLoading, isTaskExecuting } = useExecutionStateStore();
  const { openTaskPanel, closeTaskPanel } = useHomeTaskPanel({
    router,
    searchParams,
    searchQuery,
    setSelectedTaskId,
    setIsPanelOpen,
    setTaskLoading,
  });

  // NOTE: Poll only to reflect executing state onto task cards (spinner). Do NOT
  // auto-open the detail panel on execution — its backdrop covered the list and
  // made it look frozen / stuck-loading while an agent ran. The user opens a task
  // manually via onTaskClick when they want to watch progress.
  useExecutingTasksPolling({ interval: 5000 });

  const { handleSelectAll, handleToggleSelectionMode } = useHomeSelection({
    paginatedTasks,
    selectedTasks,
    setSelectedTasks,
    isSelectionMode,
    setIsSelectionMode,
    isTaskExecuting,
  });

  // --- Render ---
  // NOTE: scrollbar-thin (hover-only thin bar) — without it a bare
  // overflow-auto shows a permanent scrollbar whenever the window is narrow
  // enough (e.g. split screen) for the task list to overflow vertically.
  return (
    <div
      data-app-ready={
        taskDataReady && filtersInitialized && !filtersLoading && !filtersError ? 'true' : 'false'
      }
      className="h-[calc(100vh-4.2rem)] overflow-auto scrollbar-thin bg-background"
    >
      {/* NOTE: spacing is tight on purpose (pt-3 pb-1 here, mb-3 under the
          toolbar and the filter panel, mt-4 above the pagination). The
          due-today card is 62px against the buttons' 38px, and with the old
          sm:py-4 / mb-4 / mt-6 a page of ten tasks overflowed a maximised
          1080p window on a day with something due (#1539). */}
      <div className="mx-auto max-w-6xl px-3 sm:px-4 md:px-6 pt-3 pb-1">
        <HomePageControls
          state={state}
          themeScroll={themeScroll}
          taskCount={tasks.length}
          taskCacheInitialized={taskCacheInitialized}
          sortedTasksCount={sortedTasks.length}
          completedTasksCount={completedTasksCount}
          totalTasksCount={totalTasksCount}
          paginatedTasks={paginatedTasks}
          categories={categories}
          themes={themes}
          filterLabels={filterLabels}
          statusCounts={statusCounts}
          appMode={appMode}
          globalSettings={globalSettings}
          defaultTheme={defaultTheme}
          filtersLoading={filtersLoading}
          filtersError={filtersError}
          filterHidden={filterHidden}
          setFilterHidden={setFilterHidden}
          onRetry={refreshFilterData}
          onRevealTask={revealTask}
          onBulkUpdateStatus={bulkUpdateStatus}
          onBulkDelete={bulkDelete}
          onSelectAll={handleSelectAll}
          onToggleSelectionMode={handleToggleSelectionMode}
        />

        <HomeTaskList
          paginatedTasks={paginatedTasks}
          sortedTasksCount={sortedTasks.length}
          isLoading={taskCacheLoading}
          initialized={taskCacheInitialized}
          categoryFilter={categoryFilter}
          themesInCategoryCount={themesInCategoryCount}
          themeFilter={themeFilter}
          defaultThemeId={defaultTheme?.id}
          selectedTasks={selectedTasks}
          isSelectionMode={isSelectionMode}
          currentPage={currentPage}
          totalPages={totalPages}
          itemsPerPage={itemsPerPage}
          onTaskClick={openTaskPanel}
          onStatusChange={updateStatus}
          onToggleSelect={toggleTaskSelection}
          onTaskUpdated={fetchTasks}
          onOpenInPage={(taskId) => router.push(`/tasks/${taskId}?showHeader=true`)}
          onPageChange={setCurrentPage}
          onItemsPerPageChange={setItemsPerPage}
        />
      </div>

      <TaskSlidePanel
        taskId={selectedTaskId}
        isOpen={isPanelOpen}
        onClose={closeTaskPanel}
        onTaskUpdated={fetchTasks}
      />
    </div>
  );
}

export default requireAuth(HomeClientPage);
