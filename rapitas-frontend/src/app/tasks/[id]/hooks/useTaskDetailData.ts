/**
 * useTaskDetailData
 *
 * Fetches all data needed by the task detail page: task, time entries,
 * comments, resources, and global user settings. Manages the skeleton
 * loading timer so the skeleton is shown for at least 400 ms.
 */

import { useState, useEffect, useRef } from 'react';
import type { Task, TimeEntry, Comment, Resource, UserSettings } from '@/types';
import { apiFetch, clearApiCache } from '@/lib/api-client';
import { useTaskCacheStore } from '@/stores/task-cache-store';
import { preloadTaskDetails } from '@/lib/task-api';
import { recordTaskAccess } from '@/lib/cache-warmup';
import { createLogger } from '@/lib/logger';
import { useTranslations } from 'next-intl';
import { useTaskDetailPolling } from './useTaskDetailPolling';
import { useCliReprobeOnRunEnd } from './useCliReprobeOnRunEnd';
import type { CliAvailability } from '@/feature/developer-mode/components/ai-accordion-panel/ExecutionCapabilityGuide';

const logger = createLogger('useTaskDetailData');

/** Minimum time (ms) the skeleton must be visible on initial load. */
const SKELETON_MIN_DURATION = 400;

export interface UseTaskDetailDataParams {
  resolvedTaskId: string | null | undefined;
}

export interface UseTaskDetailDataResult {
  task: Task | null;
  setTask: React.Dispatch<React.SetStateAction<Task | null>>;
  loading: boolean;
  showSkeleton: boolean;
  error: string | null;
  timeEntries: TimeEntry[];
  setTimeEntries: React.Dispatch<React.SetStateAction<TimeEntry[]>>;
  comments: Comment[];
  setComments: React.Dispatch<React.SetStateAction<Comment[]>>;
  resources: Resource[];
  setResources: React.Dispatch<React.SetStateAction<Resource[]>>;
  globalSettings: UserSettings | null;
  /**
   * CLI availability snapshot from `/agent-availability?cliOnly=1`. Used by
   * the agent execution capability guide. Null when the probe hasn't returned
   * yet or failed — callers should treat null as "unknown" (optimistic).
   */
  cliAvailability: CliAvailability | null;
  /**
   * Force a fresh CLI availability probe (bypasses both the client and the
   * 5-min server cache). Call after an agent run ends so a CLI that falsely
   * read as unavailable mid-run is re-evaluated once the CPU is free.
   */
  refetchCliAvailability: () => Promise<void>;
  showAIAssistant: boolean;
  setShowAIAssistant: React.Dispatch<React.SetStateAction<boolean>>;
  refreshTask: () => Promise<void>;
}

/**
 * Loads all task detail page data in parallel and manages skeleton visibility.
 *
 * @param params - Contains resolvedTaskId used to build API URLs.
 * @returns Task data, loading state, and per-entity state setters.
 */
export function useTaskDetailData({
  resolvedTaskId,
}: UseTaskDetailDataParams): UseTaskDetailDataResult {
  const t = useTranslations('task');

  const [task, setTask] = useState<Task | null>(null);
  const [loading, setLoading] = useState(true);
  const [showSkeleton, setShowSkeleton] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [timeEntries, setTimeEntries] = useState<TimeEntry[]>([]);
  const [comments, setComments] = useState<Comment[]>([]);
  const [resources, setResources] = useState<Resource[]>([]);
  const [globalSettings, setGlobalSettings] = useState<UserSettings | null>(null);
  const [cliAvailability, setCliAvailability] = useState<CliAvailability | null>(null);
  const [showAIAssistant, setShowAIAssistant] = useState(false);

  const skeletonTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const skeletonStartRef = useRef<number>(Date.now());
  const taskLoadedRef = useRef(false);

  /** Re-fetches task without affecting skeleton state. */
  const refreshTask = async () => {
    if (!resolvedTaskId) return;
    try {
      clearApiCache(`/tasks/${resolvedTaskId}`);
      const data = await apiFetch<Task>(`/tasks/${resolvedTaskId}`, {
        cacheTime: 24 * 60 * 60 * 1000,
      });
      setTask(data);
    } catch (err) {
      // NOTE: transientError, not error — under auto-run load every API response
      // can slow to 5–30 s and this poll gives up after its retries (2026-12-07).
      // The next poll recovers, so a timeout is a warning; console.error made the
      // dev overlay show it as an application error. Real failures stay errors.
      logger.transientError('Failed to refresh task:', err);
    }
  };

  const { refetchCliAvailability, isAgentExecuting } = useCliReprobeOnRunEnd(
    resolvedTaskId,
    setCliAvailability,
  );

  // Keep `task` live while the workflow is active (see useTaskDetailPolling).
  useTaskDetailPolling({
    resolvedTaskId,
    hasTask: !!task,
    workflowStatus: task?.workflowStatus,
    isAgentExecuting,
    refreshTask,
  });

  useEffect(() => {
    const isInitialLoad = !taskLoadedRef.current;

    const fetchTask = async (initialLoad: boolean) => {
      try {
        // Seed from the already-loaded task list so the detail renders IMMEDIATELY
        // instead of holding a skeleton while the network fetch is in flight. When
        // the backend is momentarily busy (e.g. an agent run doing git/worktree
        // work) that fetch can take seconds, which is the "selected task stays on
        // 読み込み中 then appears" symptom. The fresh fetch below still revalidates
        // (covers post-split subtask changes the cached list might miss).
        const seed =
          initialLoad && resolvedTaskId
            ? useTaskCacheStore
                .getState()
                .tasks.find((cachedTask) => cachedTask.id === parseInt(resolvedTaskId, 10))
            : undefined;
        if (seed) {
          setTask(seed);
          taskLoadedRef.current = true;
          setLoading(false);
          setShowSkeleton(false);
        } else if (initialLoad) {
          setLoading(true);
          setShowSkeleton(true);
          skeletonStartRef.current = Date.now();
        }
        // NOTE: Revalidate fresh: the shared /tasks/:id cache is 24h and persisted,
        // so the detail could show a stale task whose `subtasks` predate a
        // server-side split. userAction: opening the detail is a user operation
        // (task 1548); the 5 s refreshTask poll is not.
        if (resolvedTaskId) {
          clearApiCache(`/tasks/${resolvedTaskId}`);
        }
        const data = await apiFetch<Task>(`/tasks/${resolvedTaskId}`, {
          cacheTime: 24 * 60 * 60 * 1000,
          userAction: true,
        });
        setTask(data);
        taskLoadedRef.current = true;

        if (resolvedTaskId) {
          const numericId = parseInt(resolvedTaskId, 10);
          if (!isNaN(numericId)) {
            recordTaskAccess(numericId);
          }
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : t('fetchFailed'));
      } finally {
        if (initialLoad) {
          setLoading(false);
          const elapsed = Date.now() - skeletonStartRef.current;
          const remaining = SKELETON_MIN_DURATION - elapsed;
          if (remaining > 0) {
            skeletonTimerRef.current = setTimeout(() => {
              setShowSkeleton(false);
            }, remaining);
          } else {
            setShowSkeleton(false);
          }
        }
      }
    };

    const fetchTimeEntries = async () => {
      try {
        const data = await apiFetch<TimeEntry[]>(`/tasks/${resolvedTaskId}/time-entries`, {
          cacheTime: 60 * 60 * 1000,
        });
        setTimeEntries(data);
      } catch (err) {
        logger.error('Failed to fetch time entries:', err);
      }
    };

    const fetchComments = async () => {
      try {
        const data = await apiFetch<Comment[]>(`/tasks/${resolvedTaskId}/comments`, {
          cacheTime: 60 * 60 * 1000,
        });
        setComments(data);
      } catch (err) {
        logger.error('Failed to fetch comments:', err);
      }
    };

    const fetchResources = async () => {
      try {
        const data = await apiFetch<Resource[]>(`/tasks/${resolvedTaskId}/resources`, {
          cacheTime: 60 * 60 * 1000,
        });
        setResources(data);
      } catch (err) {
        logger.error('Failed to fetch resources:', err);
      }
    };

    const fetchGlobalSettings = async () => {
      try {
        const data = await apiFetch<UserSettings>('/settings', {
          cacheTime: 6 * 60 * 60 * 1000,
        });
        setGlobalSettings(data);
        if (data.aiTaskAnalysisDefault) {
          setShowAIAssistant(true);
        }
      } catch (err) {
        logger.error('Failed to fetch global settings:', err);
      }
    };

    // NOTE: Probe whether claude / codex / gemini CLIs are reachable.
    // The backend caches this for 5 minutes so polling per-task is cheap.
    // A failure leaves cliAvailability=null which the capability guide
    // treats as "unknown / optimistic ready" — execution itself will surface
    // a clear error if no CLI is actually installed.
    const fetchCliAvailability = async () => {
      try {
        const data = await apiFetch<CliAvailability>('/agent-availability?cliOnly=1', {
          cacheTime: 60 * 1000,
        });
        setCliAvailability(data);
      } catch (err) {
        logger.error('Failed to fetch CLI availability:', err);
      }
    };

    if (resolvedTaskId) {
      Promise.all([
        fetchTask(isInitialLoad),
        fetchTimeEntries(),
        fetchComments(),
        fetchResources(),
        fetchGlobalSettings(),
        fetchCliAvailability(),
      ]);
    }

    return () => {
      if (skeletonTimerRef.current) {
        clearTimeout(skeletonTimerRef.current);
        skeletonTimerRef.current = null;
      }
    };
  }, [resolvedTaskId, t]);

  // NOTE: Fallback safety for skeleton display.
  // If main useEffect re-triggers and clears the timer,
  // ensure showSkeleton is set to false when loading completes.
  useEffect(() => {
    if (!loading && showSkeleton && taskLoadedRef.current) {
      setShowSkeleton(false);
    }
  }, [loading, showSkeleton]);

  // Preload subtask details after task is loaded
  useEffect(() => {
    if (task?.subtasks && task.subtasks.length > 0) {
      const subtaskIds = task.subtasks.map((s) => s.id);
      preloadTaskDetails(subtaskIds);
    }
  }, [task?.subtasks]);

  return {
    task,
    setTask,
    loading,
    showSkeleton,
    error,
    timeEntries,
    setTimeEntries,
    comments,
    setComments,
    resources,
    setResources,
    globalSettings,
    cliAvailability,
    refetchCliAvailability,
    showAIAssistant,
    setShowAIAssistant,
    refreshTask,
  };
}
