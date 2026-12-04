/**
 * useThemeAutoRun
 *
 * Fetches and controls the auto-run state for a single theme.
 * Re-fetches on the `home_state` change signal; polls only while it is lost.
 */
'use client';
import { useState, useEffect, useCallback, useRef } from 'react';
import { API_BASE_URL } from '@/utils/api';
import { useOnVisible } from '@/hooks/common/useOnVisible';
import { getAppHidden, subscribeAppHidden } from '@/hooks/common/app-visibility-store';
import { useHomeStateSync } from '@/hooks/common/home-state-sync';

import type {
  ActiveTask,
  AutoRunData,
  CurrentTask,
  ThemeAutoRunState,
} from './theme-auto-run.types';

export type {
  ActiveTask,
  AutoRunData,
  AwaitingApprovalEntry,
  AutoRunStatus,
  AwaitingCiEntry,
  CurrentTask,
  ReworkSummary,
  ThemeAutoRunState,
} from './theme-auto-run.types';

/**
 * Attach the companions to the head so the progress strip, which receives only
 * the current task, can show parallel work.
 *
 * @param currentTask - Head task from the response / 先頭タスク
 * @param activeTasks - Every running task / 動作中の全タスク
 * @returns The head with its companions, or null / 同伴タスク付きの先頭
 */
export function withCompanions(
  currentTask: CurrentTask | null,
  activeTasks: ActiveTask[] | undefined,
): CurrentTask | null {
  if (!currentTask) return null;
  const companions = (activeTasks ?? []).filter((a) => a.role === 'companion');
  return companions.length > 0 ? { ...currentTask, companions } : currentTask;
}

/** What the hook returns, so one call can feed several components. */
export type ThemeAutoRunControl = ReturnType<typeof useThemeAutoRun>;

/**
 * How long an action keeps retrying while the backend cannot be reached (ms).
 * The backend restarts itself to apply new commits (dev.js, exit code 75); a
 * restart takes from a few seconds to about a minute.
 */
export const AUTO_RUN_ACTION_RETRY_MS = 90_000;

/** `error` value when the server stayed unreachable for the whole retry window. */
export const AUTO_RUN_ERROR_UNREACHABLE = 'unreachable';

type ActionResponse = { success: boolean; error?: string; autoRun?: ThemeAutoRunState };

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * POST an auto-run action, retrying while the backend is down or still starting.
 *
 * NOTE: Added 2026-11-21. 再開 pressed during a backend restart failed once
 * with "Failed to fetch" and the run stayed paused. Retrying is safe because
 * all three actions are idempotent: start is a no-op when already running,
 * pause and stop write the same status again.
 *
 * @param themeId - Theme to act on / 対象テーマID
 * @param action - start / pause / stop / 操作
 * @param order - Selection order for start / 開始時の選択順
 * @param onRetrying - Told when retrying starts / 再試行中かを通知する
 * @returns The response body, or null when the server stayed unreachable / 応答本文（接続できなければ null）
 */
async function postActionWithRetry(
  themeId: number,
  action: 'start' | 'pause' | 'stop',
  order: 'priority' | 'created' | undefined,
  onRetrying: (retrying: boolean) => void,
): Promise<ActionResponse | null> {
  const deadline = Date.now() + AUTO_RUN_ACTION_RETRY_MS;
  for (let attempt = 0; ; attempt++) {
    try {
      const res = await fetch(`${API_BASE_URL}/themes/${themeId}/auto-run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, order }),
      });
      // 502-504 come from a backend that is going down or not yet serving;
      // any other status is the handler's own answer and is returned as is.
      if (!(res.status >= 502 && res.status <= 504)) return (await res.json()) as ActionResponse;
    } catch (err) {
      // fetch rejects with TypeError when nothing answers on the port.
      if (!(err instanceof TypeError)) throw err;
    }
    if (Date.now() >= deadline) return null;
    onRetrying(true);
    await sleep(Math.min(1_000 * 2 ** attempt, 5_000));
  }
}

/**
 * Hook for managing theme auto-run state and sending control actions.
 *
 * @param themeId - Theme to control; null/undefined → returns idle state
 * @param isDevelopment - Whether the theme supports execution / 実行可能テーマか
 * @returns auto-run data, loading state, error, and action handlers
 */
export function useThemeAutoRun(themeId: number | null | undefined, isDevelopment?: boolean) {
  const [data, setData] = useState<AutoRunData | null>(null);
  const [loading, setLoading] = useState(false);
  const [actionLoading, setActionLoading] = useState(false);
  // True while an action waits for a restarting backend to come back.
  const [reconnecting, setReconnecting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const requestVersionRef = useRef(0);

  // Resolves true only when the response was applied, so a failed read is retried.
  const fetchState = useCallback(async () => {
    if (!themeId || !isDevelopment) return false;
    // Skip while in tray — saves a network round-trip; useOnVisible re-checks on return.
    // getAppHidden() covers minimize, which occlusion-disabled WebView2 doesn't
    // report via document.hidden.
    if ((typeof document !== 'undefined' && document.hidden) || getAppHidden()) return false;
    const requestVersion = ++requestVersionRef.current;
    try {
      const res = await fetch(`${API_BASE_URL}/themes/${themeId}/auto-run`);
      if (!res.ok) return false;
      const json = (await res.json()) as { success: boolean } & Partial<AutoRunData>;
      // 初回・復帰の遅い応答で、通知から取得した状態を巻き戻さない。
      if (requestVersion !== requestVersionRef.current) return false;
      if (json.success && json.autoRun) {
        setData({
          autoRun: json.autoRun,
          currentTask: withCompanions(json.currentTask ?? null, json.activeTasks),
          remainingCount: json.remainingCount ?? 0,
          activeTasks: json.activeTasks,
          awaitingCi: json.awaitingCi,
          awaitingApproval: json.awaitingApproval,
          restartWait: json.restartWait === true,
          pendingUpdateCount:
            typeof json.pendingUpdateCount === 'number' ? json.pendingUpdateCount : null,
        });
        return true;
      }
    } catch {
      // Network error — non-fatal, the next signal or poll retries
    }
    return false;
  }, [themeId, isDevelopment]);

  // Initial load whenever the target theme changes.
  useEffect(() => {
    if (!themeId || !isDevelopment) {
      setData(null);
      return;
    }
    setLoading(true);
    fetchState().finally(() => setLoading(false));
    const versions = requestVersionRef;
    return () => {
      versions.current++;
    };
  }, [themeId, isDevelopment, fetchState]);

  useHomeStateSync(fetchState, {
    topics: ['tasks'],
    enabled: !!themeId && !!isDevelopment,
    resetKey: themeId,
  });

  // Re-fetch immediately when the user returns from tray/another app.
  useOnVisible(fetchState);

  // Re-fetch immediately on restore from minimize. visibilitychange (behind
  // useOnVisible above) never fires for that transition because occlusion is
  // intentionally disabled, so without this only the next signal or poll
  // would pick it back up.
  useEffect(
    () =>
      subscribeAppHidden(() => {
        if (!getAppHidden()) fetchState();
      }),
    [fetchState],
  );

  const sendAction = useCallback(
    async (action: 'start' | 'pause' | 'stop', order?: 'priority' | 'created') => {
      if (!themeId) return;
      setActionLoading(true);
      setError(null);
      try {
        const json = await postActionWithRetry(themeId, action, order, setReconnecting);
        if (!json) {
          setError(AUTO_RUN_ERROR_UNREACHABLE);
        } else if (!json.success) {
          setError(json.error ?? 'Auto-run action failed');
        } else {
          // Optimistically update state then re-fetch
          if (json.autoRun) {
            setData((prev) =>
              prev
                ? { ...prev, autoRun: json.autoRun! }
                : { autoRun: json.autoRun!, currentTask: null, remainingCount: 0 },
            );
          }
          // Re-fetch full data after short delay
          setTimeout(fetchState, 500);
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Network error');
      } finally {
        setReconnecting(false);
        setActionLoading(false);
      }
    },
    [themeId, fetchState],
  );

  return {
    data,
    loading,
    actionLoading,
    reconnecting,
    error,
    start: (order?: 'priority' | 'created') => sendAction('start', order),
    pause: () => sendAction('pause'),
    stop: () => sendAction('stop'),
    refresh: fetchState,
  };
}
