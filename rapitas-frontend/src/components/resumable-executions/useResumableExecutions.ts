'use client';
// use-resumable-executions

import { useState, useEffect, useCallback, useRef } from 'react';
import { useTranslations } from 'next-intl';
import { API_BASE_URL, fetchWithRetry } from '@/utils/api';
import { useBackendHealth } from '@/hooks/common/useBackendHealth';
import { useHomeStateSync } from '@/hooks/common/home-state-sync';
import { useOnVisible } from '@/hooks/common/useOnVisible';
import { getAppHidden, subscribeAppHidden } from '@/hooks/common/app-visibility-store';
import { useExecutionStateStore } from '@/stores/execution-state-store';
import { createLogger } from '@/lib/logger';
import type { ResumableExecution } from './types';
import { useResumableActions } from './useResumableActions';

const logger = createLogger('useResumableExecutions');

export interface UseResumableExecutionsReturn {
  executions: ResumableExecution[];
  isLoading: boolean;
  isDismissed: boolean;
  resumingIds: Set<number>;
  dismissingIds: Set<number>;
  connectionError: Error | null;
  isConnected: boolean;
  isIntentionalRestart: boolean;
  runningCount: number;
  interruptedCount: number;
  setIsDismissed: (v: boolean) => void;
  setConnectionError: (e: Error | null) => void;
  fetchResumableExecutions: () => Promise<ResumableExecution[]>;
  handleResume: (executionId: number, isAutoResume?: boolean) => Promise<void>;
  handleDismiss: (executionId: number) => Promise<void>;
  handleDismissAll: () => Promise<void>;
  handleResumeAll: () => Promise<void>;
  formatTimeAgo: (dateString: string) => string;
}

/**
 * Provides the data of resumable executions and wires in their actions.
 *
 * @returns State, derived counts, and action handlers for the banner component.
 */
export function useResumableExecutions(): UseResumableExecutionsReturn {
  const tNotification = useTranslations('notification');
  const t = useTranslations('banner');

  const [executions, setExecutions] = useState<ResumableExecution[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [isDismissed, setIsDismissed] = useState(false);
  const [connectionError, setConnectionError] = useState<Error | null>(null);

  const disconnectTimerRef = useRef<number | null>(null);
  const requestVersionRef = useRef(0);
  useEffect(
    () => () => {
      requestVersionRef.current++;
    },
    [],
  );
  const executingTasksSize = useExecutionStateStore((state) => state.executingTasks.size);

  // Resolves null when the list could not be read.
  const loadExecutions = useCallback(async () => {
    // Skip while backgrounded; this is a global always-mounted poller, so it's a
    // steady drain when the user is in another app. useOnVisible refreshes on
    // return. getAppHidden() covers minimize, which occlusion-disabled WebView2
    // doesn't report via document.hidden.
    if ((typeof document !== 'undefined' && document.hidden) || getAppHidden()) return null;
    const requestVersion = ++requestVersionRef.current;
    try {
      setConnectionError(null);
      const res = await fetchWithRetry(
        `${API_BASE_URL}/agents/resumable-executions`,
        undefined,
        2,
        500,
        5000,
        { silent: true },
      );
      if (requestVersion !== requestVersionRef.current) return null;
      if (res.ok) {
        const data: ResumableExecution[] = await res.json();
        // 初回・復帰の遅い応答や失敗で、通知取得の結果を消さない。
        if (requestVersion !== requestVersionRef.current) return null;
        setExecutions((prev) => {
          const prevIds = new Set(prev.map((e) => e.id));
          // Reset dismissed only when genuinely new executions arrive
          if (data.some((e) => !prevIds.has(e.id)) && data.length > 0) setIsDismissed(false);
          return data;
        });
        return data;
      } else {
        logger.warn(`Failed to fetch resumable executions: ${res.status} ${res.statusText}`);
        // 503 means the backend explicitly couldn't verify interrupted-execution
        // state (DB query failure) — surface it as a connection issue rather than
        // silently treating the resulting empty list as "nothing interrupted".
        if (res.status === 503) {
          setConnectionError(new Error(t('backendDisconnected')));
        }
        setExecutions([]);
        return null;
      }
    } catch (error) {
      if (requestVersion !== requestVersionRef.current) return null;
      const errMsg = error instanceof Error ? error.message : String(error);
      logger.warn(`Failed to fetch resumable executions: ${errMsg}`);
      setConnectionError(error instanceof Error ? error : new Error(String(error)));
      setExecutions([]);
      return null;
    } finally {
      if (requestVersion === requestVersionRef.current) setIsLoading(false);
    }
  }, [t]);

  const fetchResumableExecutions = useCallback(
    async () => (await loadExecutions()) ?? [],
    [loadExecutions],
  );

  const { isConnected, isIntentionalRestart } = useBackendHealth({
    onReconnectAction: () => {
      logger.info('Backend reconnected, re-fetching executions');
      // NOTE: Cancel pending disconnect error timer (server came back before the delay)
      if (disconnectTimerRef.current) {
        clearTimeout(disconnectTimerRef.current);
        disconnectTimerRef.current = null;
      }
      setIsLoading(true);
      setConnectionError(null);
      fetchResumableExecutions();
      // NOTE: Also refresh filter data (categories/themes) which may have errored during restart
      import('@/stores/filter-data-store')
        .then(({ useFilterDataStore }) => {
          useFilterDataStore.getState().refreshData(true);
        })
        .catch(() => {});
    },
    onDisconnectAction: () => {
      logger.info('Backend disconnected');
      // NOTE: Delay error display by 10 seconds to suppress toast during intentional manual restarts.
      // If the server comes back within this window, onReconnectAction clears the error.
      disconnectTimerRef.current = window.setTimeout(() => {
        setConnectionError(new Error(t('backendDisconnected')));
      }, 10000);
    },
  });

  const {
    resumingIds,
    dismissingIds,
    fetchAutoResumeSetting,
    handleResume,
    handleDismiss,
    handleDismissAll,
    handleResumeAll,
  } = useResumableActions({ executions, setExecutions, isLoading, setIsDismissed });

  // Run initial fetch once the backend connection is confirmed
  const initialFetchDoneRef = useRef(false);
  useEffect(() => {
    if (!isConnected || initialFetchDoneRef.current) return;
    initialFetchDoneRef.current = true;
    fetchAutoResumeSetting();
    fetchResumableExecutions();
  }, [isConnected, fetchAutoResumeSetting, fetchResumableExecutions]);

  // Re-fetch immediately when new executing tasks appear in the global store
  const prevExecutingTasksSizeRef = useRef(executingTasksSize);
  useEffect(() => {
    if (executingTasksSize > prevExecutingTasksSizeRef.current && isConnected)
      fetchResumableExecutions();
    prevExecutingTasksSizeRef.current = executingTasksSize;
  }, [executingTasksSize, isConnected, fetchResumableExecutions]);

  // false when the list could not be read, so the signal hook retries.
  const syncExecutions = useCallback(
    async () => (await loadExecutions()) !== null,
    [loadExecutions],
  );
  useHomeStateSync(syncExecutions, {
    topics: ['executions', 'tasks'],
    enabled: isConnected && !isDismissed,
  });

  // Refresh immediately when the user returns to rapitas.
  useOnVisible(() => {
    if (!isDismissed && isConnected) fetchResumableExecutions();
  });

  // Refresh immediately on restore from minimize. visibilitychange (behind
  // useOnVisible above) never fires for that transition because occlusion is
  // intentionally disabled, so without this only the next signal or poll
  // would pick it back up.
  useEffect(() => {
    return subscribeAppHidden(() => {
      if (!getAppHidden() && !isDismissed && isConnected) fetchResumableExecutions();
    });
  }, [isDismissed, isConnected, fetchResumableExecutions]);

  /**
   * Converts an ISO date string to a localised relative-time label.
   *
   * @param dateString - ISO 8601 date string.
   * @returns Localised relative time string (e.g. "3分前").
   */
  const formatTimeAgo = (dateString: string) => {
    const diffMs = Date.now() - new Date(dateString).getTime();
    const diffMins = Math.floor(diffMs / 60000);
    const diffHours = Math.floor(diffMins / 60);
    const diffDays = Math.floor(diffHours / 24);
    if (diffDays > 0) return tNotification('daysAgo', { count: diffDays });
    if (diffHours > 0) return tNotification('hoursAgo', { count: diffHours });
    if (diffMins > 0) return tNotification('minutesAgo', { count: diffMins });
    return tNotification('justNow');
  };

  const runningCount = executions.filter(
    (e) => e.status === 'running' || e.status === 'waiting_for_input',
  ).length;
  const interruptedCount = executions.filter((e) => e.status === 'interrupted').length;

  return {
    executions,
    isLoading,
    isDismissed,
    resumingIds,
    dismissingIds,
    connectionError,
    isConnected,
    isIntentionalRestart,
    runningCount,
    interruptedCount,
    setIsDismissed,
    setConnectionError,
    fetchResumableExecutions,
    handleResume,
    handleDismiss,
    handleDismissAll,
    handleResumeAll,
    formatTimeAgo,
  };
}
