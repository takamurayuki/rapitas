'use client';
// useImplementationSummary

import { useState, useEffect, useCallback, useRef } from 'react';
import { API_BASE_URL } from '@/utils/api';
import type { WorkflowStatus } from '@/types';
import type { ImplementationSummary } from './implementation-summary.types';

interface SummaryState {
  taskId: number;
  summary: ImplementationSummary | null;
  error: boolean;
  isLoading: boolean;
}

/**
 * Load a task's implementation summary on open, on a status change and on
 * demand. Deliberately not on SSE events or polling: the server runs git and gh.
 *
 * @param taskId - Task id / タスクID
 * @param effectiveStatus - Current workflow status / 現在の実効状態
 * @returns Summary (kept across reloads and failures), flags and reload / 要約と再読み込み
 */
export function useImplementationSummary(taskId: number, effectiveStatus: WorkflowStatus | null) {
  const [state, setState] = useState<SummaryState>({
    taskId,
    summary: null,
    error: false,
    isLoading: false,
  });
  const requestRef = useRef(0);

  const refetch = useCallback(async () => {
    const request = ++requestRef.current;
    setState((prev) => ({
      taskId,
      summary: prev.taskId === taskId ? prev.summary : null,
      error: prev.taskId === taskId && prev.error,
      isLoading: true,
    }));
    try {
      const res = await fetch(`${API_BASE_URL}/workflow/tasks/${taskId}/implementation`);
      const data = (await res.json()) as ImplementationSummary & { success?: boolean };
      if (!res.ok || !data.success) throw new Error('implementation summary failed');
      // A slower, older request must not overwrite a newer one.
      if (request !== requestRef.current) return;
      setState({ taskId, summary: data, error: false, isLoading: false });
    } catch {
      if (request !== requestRef.current) return;
      // The previous summary stays, so the tab does not vanish on a failed reload.
      setState((prev) => ({ ...prev, error: true, isLoading: false }));
    }
  }, [taskId]);

  const seenRef = useRef<{ taskId: number; status: WorkflowStatus | null } | null>(null);
  useEffect(() => {
    const seen = seenRef.current;
    if (!seen || seen.taskId !== taskId) {
      seenRef.current = { taskId, status: effectiveStatus };
      void refetch();
      return;
    }
    if (!effectiveStatus || effectiveStatus === seen.status) return;
    seenRef.current = { taskId, status: effectiveStatus };
    // The first resolution from null belongs to the load made on open.
    if (seen.status !== null) void refetch();
  }, [taskId, effectiveStatus, refetch]);

  const current = state.taskId === taskId;
  return {
    summary: current ? state.summary : null,
    error: current && state.error,
    isLoading: current && state.isLoading,
    refetch,
  };
}
