'use client';
/**
 * useWorkflowTracking
 *
 * Keeps the viewer's files live while the workflow runs: shared SSE events,
 * the fallback poll and the final-state refetch. Not responsible for the
 * fetch itself or for tab selection.
 */
import { useEffect, useCallback, useRef } from 'react';
import type { WorkflowStatus } from '@/types';
import { sharedEventSource } from '@/lib/sse/shared-event-source';
import { getAppHidden, subscribeAppHidden } from '@/hooks/common/app-visibility-store';
import { useOnVisible } from '@/hooks/common/useOnVisible';

const ACTIVE_STATUSES = new Set<WorkflowStatus>([
  'draft',
  'research_done',
  'plan_created',
  'plan_approved',
  'in_progress',
]);

interface WorkflowTrackingInput {
  taskId: number;
  status: WorkflowStatus | null;
  isExecuting: boolean;
  fetchedStatus: WorkflowStatus | null;
  refetch: () => unknown;
}

/**
 * @param input - Task, statuses and the refetch to drive / タスク・状態・再取得関数
 * @returns Tracking flags and the fallback poll starter / 追跡状態とポーリング開始関数
 */
export function useWorkflowTracking({
  taskId,
  status,
  isExecuting,
  fetchedStatus,
  refetch,
}: WorkflowTrackingInput) {
  const pollingRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const prevFetchedStatusRef = useRef<WorkflowStatus | null>(null);

  const stopPolling = useCallback(() => {
    if (pollingRef.current) {
      clearInterval(pollingRef.current);
      pollingRef.current = null;
    }
  }, []);

  const startPolling = useCallback(
    (intervalMs: number = 3000) => {
      stopPolling();
      pollingRef.current = setInterval(() => {
        refetch();
      }, intervalMs);
    },
    [refetch, stopPolling],
  );

  // Stop polling on component unmount
  useEffect(() => {
    return () => stopPolling();
  }, [stopPolling]);

  // Keep the viewer live during an ACTIVE workflow so saved artifacts reflect
  // without a reload. Primary signal is the shared SSE connection (filtered to
  // this task); 3s polling is only a fallback while SSE is disconnected and the
  // window is visible — never while hidden, since sharedEventSource closes the
  // connection on hide (backend visibility hardening).
  const isTerminal = status === 'completed' || status === 'verify_done';
  const shouldTrack = !isTerminal && (isExecuting || (!!status && ACTIVE_STATUSES.has(status)));

  useEffect(() => {
    if (!shouldTrack) {
      stopPolling();
      return;
    }

    const isHidden = () => (typeof document !== 'undefined' && document.hidden) || getAppHidden();

    const handleTaskEvent = (event: MessageEvent) => {
      try {
        const data = JSON.parse(event.data) as { taskId?: number };
        if (data?.taskId === taskId) refetch();
      } catch {
        // Malformed payload — ignore; the next event or fallback polling catches up.
      }
    };
    const unsubPhase = sharedEventSource.subscribe('phase_transition', handleTaskEvent);
    const unsubItem = sharedEventSource.subscribe('item_update', handleTaskEvent);

    const syncFallbackPolling = (connected: boolean) => {
      if (!connected && !isHidden()) startPolling(3000);
      else stopPolling();
    };
    const unsubConn = sharedEventSource.onConnectionChange(syncFallbackPolling);
    const handleVisibilityChange = () => syncFallbackPolling(sharedEventSource.isConnected());
    document.addEventListener('visibilitychange', handleVisibilityChange);
    const unsubAppHidden = subscribeAppHidden(() =>
      syncFallbackPolling(sharedEventSource.isConnected()),
    );

    return () => {
      unsubPhase();
      unsubItem();
      unsubConn();
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      unsubAppHidden();
      stopPolling();
    };
  }, [shouldTrack, taskId, refetch, startPolling, stopPolling]);

  useOnVisible(() => {
    if (shouldTrack) refetch();
  });

  // Stop polling and refetch when status reaches final state
  useEffect(() => {
    if (fetchedStatus && fetchedStatus !== prevFetchedStatusRef.current && pollingRef.current) {
      prevFetchedStatusRef.current = fetchedStatus;
      // Stop polling when reaching final states (completed, verify_done)
      if (fetchedStatus === 'completed' || fetchedStatus === 'verify_done') {
        stopPolling();
      }
      refetch();
    }
    if (fetchedStatus && !prevFetchedStatusRef.current) {
      prevFetchedStatusRef.current = fetchedStatus;
    }
  }, [fetchedStatus, stopPolling, refetch]);

  // `shouldTrack` covers SSE-driven tracking (the common case, no JS interval);
  // `pollingRef.current !== null` covers the fallback/one-shot polling windows
  // (SSE disconnected, or handleAdvance's transient post-advance poll) where
  // shouldTrack may still be false. Consumers (WorkflowViewer's next-phase
  // button) read this as "is the workflow being auto-tracked right now" —
  // narrowing it to the JS-timer-only definition would make the button
  // reappear during SSE-driven ACTIVE tracking (see plan.md §isPollingの意味論保持).
  const isPolling = shouldTrack || pollingRef.current !== null;

  return { shouldTrack, startPolling, isPolling };
}
