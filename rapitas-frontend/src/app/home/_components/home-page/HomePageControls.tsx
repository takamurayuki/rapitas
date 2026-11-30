'use client';
/**
 * HomePageControls
 *
 * Draws the home page's toolbar and filter panel and maps page state onto them.
 * Not responsible for the task list or for owning any state.
 */
import React from 'react';
import type { Category, Label, Task, Theme, UserSettings } from '@/types';
import type { useHomeState } from '../../_hooks/useHomeState';
import type { useThemeScroll } from '../../_hooks/useThemeScroll';
import { HomeToolbar } from '../HomeToolbar';
import { HomeFilterPanel } from '../HomeFilterPanel';

interface HomePageControlsProps {
  state: ReturnType<typeof useHomeState>;
  themeScroll: ReturnType<typeof useThemeScroll>;
  taskCount: number;
  taskCacheInitialized: boolean;
  sortedTasksCount: number;
  completedTasksCount: number;
  totalTasksCount: number;
  paginatedTasks: Task[];
  categories: Category[];
  themes: Theme[];
  filterLabels: Label[];
  statusCounts: Record<string, number>;
  appMode: string;
  globalSettings: UserSettings | null;
  defaultTheme: Theme | null;
  filtersLoading: boolean;
  filtersError: string | null;
  filterHidden: boolean;
  setFilterHidden: (hidden: boolean) => void;
  onRetry: (force: boolean) => void;
  onRevealTask: (id: number) => void;
  onBulkUpdateStatus: (status: string) => void;
  onBulkDelete: () => void;
  onSelectAll: () => void;
  onToggleSelectionMode: () => void;
}

/**
 * Toolbar and filter panel of the home page.
 *
 * @param props - Page state, derived data and callbacks. / 画面の状態と派生値、コールバック
 * @returns The controls above the task list. / 一覧の上の操作欄
 */
export function HomePageControls({
  state,
  themeScroll,
  taskCount,
  taskCacheInitialized,
  sortedTasksCount,
  completedTasksCount,
  totalTasksCount,
  paginatedTasks,
  categories,
  themes,
  filterLabels,
  statusCounts,
  appMode,
  globalSettings,
  defaultTheme,
  filtersLoading,
  filtersError,
  filterHidden,
  setFilterHidden,
  onRetry,
  onRevealTask,
  onBulkUpdateStatus,
  onBulkDelete,
  onSelectAll,
  onToggleSelectionMode,
}: HomePageControlsProps) {
  const { categoryFilter, themeFilter, isSelectionMode, isFilterExpanded } = state;

  // Truly-empty workspace (no task at all, after the first fetch). The toolbar
  // is hidden there — its counts and bulk-selection controls have nothing to act
  // on, and they competed with the empty-state「タスクを作成」CTA. The FILTER
  // panel stays: a new account already has categories (開発 / 学習), so hiding it
  // left no way to choose the category or theme to work in before the first task
  // existed.
  const isEmptyWorkspace = taskCacheInitialized && taskCount === 0;

  // The toolbar auto-execution toggle controls the ACTIVE development theme's
  // auto-run. Resolve the selected (or default) theme and gate on isDevelopment;
  // null hides the toggle for non-dev themes.
  const selectedThemeForAutoRun = themes.find((th) => th.id === themeFilter) ?? defaultTheme;
  const autoRunTheme = selectedThemeForAutoRun?.isDevelopment ? selectedThemeForAutoRun : null;

  return (
    <>
      {!isEmptyWorkspace && (
        <HomeToolbar
          completedTasksCount={completedTasksCount}
          totalTasksCount={totalTasksCount}
          hasVisibleTasks={!taskCacheInitialized || sortedTasksCount > 0}
          isSelectionMode={isSelectionMode}
          selectedTasksSize={state.selectedTasks.size}
          paginatedTasks={paginatedTasks}
          themeFilter={themeFilter}
          defaultThemeId={defaultTheme?.id}
          autoRunTheme={autoRunTheme}
          onRevealTask={onRevealTask}
          onBulkUpdateStatus={onBulkUpdateStatus}
          onBulkDelete={onBulkDelete}
          onSelectAll={onSelectAll}
          onToggleSelectionMode={onToggleSelectionMode}
          filterScope={
            filterHidden && !isSelectionMode && categories.length > 0
              ? {
                  category: categories.find((c) => c.id === categoryFilter),
                  theme: themes.find((th) => th.id === themeFilter),
                  onShow: () => setFilterHidden(false),
                }
              : null
          }
        />
      )}

      {!isSelectionMode && (
        <HomeFilterPanel
          categories={categories}
          themes={themes}
          categoryFilter={categoryFilter}
          themeFilter={themeFilter}
          filter={state.filter}
          priorityFilter={state.priorityFilter}
          labels={filterLabels}
          labelFilter={state.labelFilter}
          sortBy={state.sortBy}
          sortOrder={state.sortOrder}
          appMode={appMode}
          globalSettings={globalSettings}
          filtersLoading={filtersLoading}
          filtersError={filtersError}
          isFilterExpanded={isFilterExpanded}
          isScrollNeeded={themeScroll.isScrollNeeded}
          canScrollLeft={themeScroll.canScrollLeft}
          canScrollRight={themeScroll.canScrollRight}
          statusCounts={{ ...statusCounts, all: statusCounts.all ?? 0 }}
          themeScrollRef={themeScroll.themeScrollRef as React.RefObject<HTMLDivElement>}
          filterHidden={filterHidden}
          onFilterHiddenChange={setFilterHidden}
          onCategoryChange={(catId, newThemeId) => {
            state.setCategoryFilter(catId);
            state.setThemeFilter(newThemeId);
          }}
          onThemeChange={state.setThemeFilter}
          onFilterChange={state.setFilter}
          onPriorityChange={state.setPriorityFilter}
          onLabelChange={state.setLabelFilter}
          onSortByChange={state.setSortBy}
          onSortOrderToggle={() => state.setSortOrder((o) => (o === 'asc' ? 'desc' : 'asc'))}
          onFilterExpandedToggle={() => state.setIsFilterExpanded(!isFilterExpanded)}
          onScrollLeft={themeScroll.scrollThemeLeft}
          onScrollRight={themeScroll.scrollThemeRight}
          onRetry={onRetry}
        />
      )}
    </>
  );
}
