'use client';

import { useEffect, useRef, useCallback } from 'react';
import { API_BASE_URL } from '@/utils/api';
import { useExecutionStateStore } from '@/stores/execution-state-store';
import { useTaskCacheStore } from '@/stores/task-cache-store';
import { useOnVisible } from '@/hooks/common/useOnVisible';
import { createLogger } from '@/lib/logger';
import { getAppHidden, subscribeAppHidden } from '@/hooks/common/app-visibility-store';
import { HOME_STATE_FALLBACK_MS, useHomeStateSync } from '@/hooks/common/home-state-sync';

const logger = createLogger('useExecutingTasksPolling');

/**
 * Hook for detecting executing tasks and reflecting them to the global store.
 * Re-checks on the `home_state` change signal; polls only while it is lost.
 * Used in parent components like HomeClient and kanban pages.
 */
export function useExecutingTasksPolling(options?: {
  /** Poll interval while the change signal is lost (ms), never below 30000ms */
  interval?: number;
  /** Callback when new executing task is found */
  onExecutingTaskFound?: (taskId: number) => void;
}) {
  const { interval = HOME_STATE_FALLBACK_MS, onExecutingTaskFound } = options || {};
  const { setExecutingTask, removeExecutingTask } = useExecutionStateStore();
  const fetchTaskUpdates = useTaskCacheStore((s) => s.fetchUpdates);
  const onExecutingTaskFoundRef = useRef(onExecutingTaskFound);

  // Set of previously detected task IDs (for new detection)
  const knownTaskIdsRef = useRef<Set<number>>(new Set());

  const errorCountRef = useRef(0);
  // Start of the current run of failures. NOTE: measured from the first failure,
  // not the last success — with no change there are no requests for minutes.
  const failingSinceRef = useRef<number | null>(null);
  const requestVersionRef = useRef(0);

  useEffect(() => {
    onExecutingTaskFoundRef.current = onExecutingTaskFound;
  }, [onExecutingTaskFound]);

  const checkExecutingTasks = useCallback(async () => {
    // Skip while backgrounded (this runs on Home/Kanban which are often left
    // open behind other apps); useOnVisible re-checks on return. getAppHidden()
    // covers minimize, which occlusion-disabled WebView2 doesn't report via
    // document.hidden.
    if ((typeof document !== 'undefined' && document.hidden) || getAppHidden()) return false;
    const requestVersion = ++requestVersionRef.current;
    try {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 8000); // 8 second timeout

      const res = await fetch(`${API_BASE_URL}/tasks/executing`, {
        signal: controller.signal,
      });

      clearTimeout(timeoutId);

      if (!res.ok) {
        throw new Error(`HTTP ${res.status}: ${res.statusText}`);
      }

      const data: Array<{
        taskId: number;
        sessionId: number;
        parentId?: number | null;
        executionStatus: string;
        startedAt?: string | null;
        /** The whole (multi-phase) session's start — see agent-resume-router.ts. */
        sessionStartedAt?: string | null;
        /** Cumulative finished active time across all phases / re-runs (task #560). */
        activeTimeMs?: number;
      }> = await res.json();

      // 初回・復帰と通知の取得が重なっても、新しい取得だけを適用する。
      if (requestVersion !== requestVersionRef.current) return false;

      const currentExecutingIds = new Set<number>();

      for (const item of data) {
        if (item.executionStatus === 'running' || item.executionStatus === 'waiting_for_input') {
          currentExecutingIds.add(item.taskId);
          // Cumulative base + live tick from the CURRENT row's startedAt: the
          // base carries every finished execution (all phases / sessions), so
          // anchoring on the running row cannot double-count them. A session
          // anchor here WOULD double-count the session's own finished rows.
          // Without the field (older backend) fall back to the session anchor,
          // which at least spans phases within one session.
          const hasCumulative = typeof item.activeTimeMs === 'number';
          const elapsedAnchor = hasCumulative
            ? (item.startedAt ?? item.sessionStartedAt ?? null)
            : (item.sessionStartedAt ?? item.startedAt ?? null);
          setExecutingTask({
            taskId: item.taskId,
            sessionId: item.sessionId,
            status: item.executionStatus as 'running' | 'waiting_for_input',
            startedAt: elapsedAnchor,
            cumulativeActiveMs: hasCumulative ? item.activeTimeMs : 0,
          });

          // Reflect a running subtask on its PARENT card too: the home list does
          // not render subtasks as their own cards, so the parent shows the
          // spinner while one of its subtasks is executing. The parent's elapsed
          // timer reflects the subtask's own session start, since the parent has
          // no execution row of its own.
          if (item.parentId != null) {
            currentExecutingIds.add(item.parentId);
            setExecutingTask({
              taskId: item.parentId,
              status: 'running',
              startedAt: elapsedAnchor,
              cumulativeActiveMs: hasCumulative ? item.activeTimeMs : 0,
            });
          }

          // Only callback for newly detected tasks
          if (!knownTaskIdsRef.current.has(item.taskId) && onExecutingTaskFoundRef.current) {
            onExecutingTaskFoundRef.current(item.taskId);
          }
        }
      }

      // Remove tasks that were running but are no longer present
      let hasRemovedTasks = false;
      for (const prevId of knownTaskIdsRef.current) {
        if (!currentExecutingIds.has(prevId)) {
          removeExecutingTask(prevId);
          hasRemovedTasks = true;
        }
      }

      knownTaskIdsRef.current = currentExecutingIds;

      // Silently update tasks when running or completed
      if (currentExecutingIds.size > 0 || hasRemovedTasks) {
        fetchTaskUpdates(true); // silent mode
      }

      errorCountRef.current = 0;
      failingSinceRef.current = null;
      return true;
    } catch (error) {
      if (requestVersion !== requestVersionRef.current) return false;
      errorCountRef.current++;
      failingSinceRef.current ??= Date.now();
      const failingForMs = Date.now() - failingSinceRef.current;

      logger.warn(
        `Fetch failed (attempt ${errorCountRef.current}, failing for ${Math.round(failingForMs / 1000)}s):`,
        error,
      );

      // Reset known task state on prolonged errors.
      // CRITICAL: clear the STORE as well, not just the tracking ref. Clearing
      // only the ref strands every card in "executing" forever: the removal
      // loop above iterates the ref, so once it is empty the next successful
      // poll (returning an empty list) has nothing left to remove — the
      // spinner and the elapsed timer keep running for work that ended long
      // ago. A backend restart takes well over a minute (prisma generate), so
      // every restart reproduced this.
      if (failingForMs >= 60000) {
        // 1 minute
        logger.warn('Long-term connectivity issues, clearing known tasks');
        for (const staleId of knownTaskIdsRef.current) removeExecutingTask(staleId);
        knownTaskIdsRef.current.clear();
      }
      return false;
    }
  }, [setExecutingTask, removeExecutingTask, fetchTaskUpdates]);

  useEffect(() => {
    errorCountRef.current = 0;
    failingSinceRef.current = null;
    // Entries other screens wrote (the task detail) are checked too; otherwise a
    // run that ended before this mount would keep its card running forever.
    for (const id of useExecutionStateStore.getState().executingTasks.keys()) {
      knownTaskIdsRef.current.add(id);
    }
    // Immediate initial check
    checkExecutingTasks();
    const versions = requestVersionRef;
    return () => {
      versions.current++;
    };
  }, [checkExecutingTasks]);

  useHomeStateSync(checkExecutingTasks, {
    topics: ['executions', 'tasks'],
    fallbackMs: Math.max(interval, HOME_STATE_FALLBACK_MS),
  });

  // Re-check immediately when the user returns to rapitas.
  useOnVisible(checkExecutingTasks);

  // Re-check immediately on restore from minimize. visibilitychange (behind
  // useOnVisible above) never fires for that transition because occlusion is
  // intentionally disabled, so without this only the next signal or poll
  // would pick it back up.
  useEffect(() => {
    return subscribeAppHidden(() => {
      if (!getAppHidden()) checkExecutingTasks();
    });
  }, [checkExecutingTasks]);
}
