'use client';
/**
 * useResumableActions
 *
 * Resume / dismiss actions on the resumable-execution list, and the
 * once-per-session auto-resume. Not responsible for fetching the list.
 */
import {
  useState,
  useEffect,
  useCallback,
  useRef,
  type Dispatch,
  type SetStateAction,
} from 'react';
import { useTranslations } from 'next-intl';
import { API_BASE_URL, fetchWithRetry } from '@/utils/api';
import { createLogger } from '@/lib/logger';
import { useToast } from '@/components/ui/toast/ToastContainer';
import type { ResumableExecution } from './types';

const logger = createLogger('useResumableExecutions');

// Prevents auto-resume from firing more than once per browser session
const AUTO_RESUME_SESSION_KEY = 'rapitas_auto_resume_triggered';

interface Params {
  executions: ResumableExecution[];
  setExecutions: Dispatch<SetStateAction<ResumableExecution[]>>;
  isLoading: boolean;
  setIsDismissed: (v: boolean) => void;
}

/**
 * Actions for the resumable-execution list.
 *
 * @param params - The list and its setters / 一覧とその更新関数
 * @returns In-flight ids, the auto-resume setting loader and the handlers / 処理中ID・設定取得・操作
 */
export function useResumableActions({
  executions,
  setExecutions,
  isLoading,
  setIsDismissed,
}: Params) {
  const tc = useTranslations('common');
  const { showToast } = useToast();

  const [resumingIds, setResumingIds] = useState<Set<number>>(new Set());
  const [dismissingIds, setDismissingIds] = useState<Set<number>>(new Set());
  const [autoResume, setAutoResume] = useState(false);
  const autoResumeCheckedRef = useRef(false);

  const fetchAutoResumeSetting = useCallback(async () => {
    try {
      const res = await fetchWithRetry(`${API_BASE_URL}/settings`, undefined, 2, 500, 10000, {
        silent: true,
      });
      if (res.ok) {
        const data = await res.json();
        setAutoResume(data.autoResumeInterruptedTasks ?? false);
      }
    } catch {
      setAutoResume(false);
    }
  }, []);

  const handleResume = useCallback(
    async (executionId: number, isAutoResume = false) => {
      setResumingIds((prev) => new Set(prev).add(executionId));
      try {
        const res = await fetchWithRetry(
          `${API_BASE_URL}/agents/executions/${executionId}/resume`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
          },
        );
        if (res.ok) {
          const data = await res.json();
          setExecutions((prev) => prev.filter((e) => e.id !== executionId));
          if (!isAutoResume && data.taskId) {
            // Brief delay to let the backend start processing before redirecting
            await new Promise((resolve) => setTimeout(resolve, 500));
            window.location.href = `/tasks/${data.taskId}?showHeader=true`;
          }
        } else {
          logger.error(`Failed to resume execution: ${res.status} ${res.statusText}`);
          if (!isAutoResume) showToast(`${tc('errorOccurred')}: ${res.status}`, 'error');
        }
      } catch (error) {
        logger.warn('Error resuming execution:', error);
      } finally {
        setResumingIds((prev) => {
          const next = new Set(prev);
          next.delete(executionId);
          return next;
        });
      }
    },
    [tc, showToast, setExecutions],
  );

  // Auto-resume — runs at most once per session
  useEffect(() => {
    if (autoResumeCheckedRef.current || isLoading) return;
    autoResumeCheckedRef.current = true;
    const resumable = executions.filter((e) => e.canResume);
    if (!autoResume || resumable.length === 0) return;
    if (sessionStorage.getItem(AUTO_RESUME_SESSION_KEY) === 'true') return;
    logger.info(`Starting auto-resume for ${resumable.length} executions`);
    sessionStorage.setItem(AUTO_RESUME_SESSION_KEY, 'true');
    (async () => {
      for (const exec of resumable) await handleResume(exec.id, true);
    })();
  }, [autoResume, isLoading, executions, handleResume]);

  const handleDismiss = async (executionId: number) => {
    const exec = executions.find((e) => e.id === executionId);
    if (exec && (exec.status === 'running' || exec.status === 'waiting_for_input')) {
      // Running tasks are removed client-side only — do not acknowledge on the backend
      setExecutions((prev) => prev.filter((e) => e.id !== executionId));
      return;
    }
    setDismissingIds((prev) => new Set(prev).add(executionId));
    try {
      const res = await fetchWithRetry(
        `${API_BASE_URL}/agents/executions/${executionId}/acknowledge`,
        { method: 'POST' },
      );
      if (res.ok) setExecutions((prev) => prev.filter((e) => e.id !== executionId));
      else logger.error(`Failed to dismiss execution: ${res.status} ${res.statusText}`);
    } catch (error) {
      logger.warn('Error dismissing execution:', error);
    } finally {
      setDismissingIds((prev) => {
        const next = new Set(prev);
        next.delete(executionId);
        return next;
      });
    }
  };

  const handleDismissAll = async () => {
    for (const exec of executions) await handleDismiss(exec.id);
    setIsDismissed(true);
  };

  const handleResumeAll = async () => {
    for (const exec of executions) if (exec.canResume) await handleResume(exec.id, true);
  };

  return {
    resumingIds,
    dismissingIds,
    fetchAutoResumeSetting,
    handleResume,
    handleDismiss,
    handleDismissAll,
    handleResumeAll,
  };
}
