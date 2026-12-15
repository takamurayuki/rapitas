'use client';
// useWorkflowViewer

import { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import { useTranslations } from 'next-intl';
import type { WorkflowStatus } from '@/types';
import { useWorkflowFiles } from '@/hooks/workflow/useWorkflowFiles';
import { useLocaleStore } from '@/stores/locale-store';
import { useExecutionStateStore } from '@/stores/execution-state-store';
import { API_BASE_URL } from '@/utils/api';
import type { WorkflowMode } from './CompactWorkflowSelector';
import type { WorkflowTabId, WorkflowTabStatus } from './workflow-viewer-utils';
import { useEffectiveWorkflowStatus } from './viewer/useEffectiveWorkflowStatus';
import { useWorkflowViewerSettings } from './viewer/useWorkflowViewerSettings';
import { useWorkflowTracking } from './viewer/useWorkflowTracking';

// Auto-selection mapping for tabs corresponding to status
const STATUS_TO_TAB: Partial<Record<WorkflowStatus, WorkflowTabId>> = {
  research_done: 'research',
  plan_created: 'plan',
  in_progress: 'implement',
  awaiting_question: 'question',
  verify_done: 'verify',
  completed: 'verify',
};

export interface UseWorkflowViewerOptions {
  taskId: number;
  workflowStatus?: WorkflowStatus | null;
  workflowMode?: WorkflowMode | null;
  onStatusChange?: (newStatus: WorkflowStatus) => void;
  onWorkflowModeChange?: (mode: WorkflowMode, isOverride: boolean) => void;
  workflowModeOverride?: boolean;
}

/**
 * Manages all async state, polling, and derived values for WorkflowViewer.
 *
 * @param options - Configuration options for the workflow viewer state
 * @returns State and handler functions consumed by WorkflowViewer UI
 */
export function useWorkflowViewer({
  taskId,
  workflowStatus,
  workflowMode: _workflowMode,
  onStatusChange,
  onWorkflowModeChange,
  workflowModeOverride,
}: UseWorkflowViewerOptions) {
  const t = useTranslations('workflow');
  const tc = useTranslations('common');
  const [activeTab, setActiveTab] = useState<WorkflowTabId>('research');
  const locale = useLocaleStore((s) => s.locale);
  // Live agent-execution flag for this task. While the agent runs it writes the
  // md files, so the viewer must poll regardless of the workflow status (which
  // may be null at the start, or a transient `blocked`/`awaiting_question` that
  // is NOT in ACTIVE_STATUSES). Keys off execution so files reflect live.
  const isExecuting = useExecutionStateStore((s) =>
    taskId != null ? s.isTaskExecuting(taskId) : false,
  );
  const {
    files,
    isLoading,
    error,
    refetch,
    workflowPath,
    workflowStatus: fetchedStatus,
    verifyReview = null,
    verifyStop = null,
    postVerify = null,
  } = useWorkflowFiles(taskId);
  const [isAdvancing, setIsAdvancing] = useState(false);
  const [advanceError, setAdvanceError] = useState<string | null>(null);
  const prevStatusRef = useRef<WorkflowStatus | null>(null);
  const prevWorkflowStatusPropRef = useRef<WorkflowStatus | null | undefined>(workflowStatus);

  const { effectiveStatus, applyResolvedQuestionStatus } = useEffectiveWorkflowStatus({
    taskId,
    workflowStatus,
    fetchedStatus,
  });

  // Notify parent when fetchedStatus changes
  useEffect(() => {
    if (fetchedStatus && fetchedStatus !== prevStatusRef.current) {
      prevStatusRef.current = fetchedStatus;
      if (onStatusChange && fetchedStatus !== workflowStatus) {
        onStatusChange(fetchedStatus);
      }
    }
  }, [fetchedStatus, workflowStatus, onStatusChange]);

  // Refetch when parent workflowStatus prop is updated
  useEffect(() => {
    if (workflowStatus && workflowStatus !== prevWorkflowStatusPropRef.current) {
      prevWorkflowStatusPropRef.current = workflowStatus;
      refetch();
    }
  }, [workflowStatus, refetch]);

  // Auto-switch tabs on status change
  useEffect(() => {
    if (effectiveStatus) {
      const tab = STATUS_TO_TAB[effectiveStatus];
      if (tab) {
        setActiveTab(tab);
      }
    }
  }, [effectiveStatus]);

  const { roles, autoComplexityAnalysis } = useWorkflowViewerSettings();

  const status = (effectiveStatus ?? fetchedStatus ?? workflowStatus) as WorkflowStatus | null;
  const { startPolling, isPolling } = useWorkflowTracking({
    taskId,
    status,
    isExecuting,
    fetchedStatus,
    refetch,
  });

  const handleAdvance = useCallback(async () => {
    setIsAdvancing(true);
    setAdvanceError(null);
    try {
      const res = await fetch(`${API_BASE_URL}/workflow/tasks/${taskId}/advance`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ language: locale }),
      });
      const data = await res.json();
      if (!res.ok || !data.success) {
        setAdvanceError(data.error || t('viewer.advanceFailed'));
      } else if (data.async) {
        // Async execution: monitor state with polling
        startPolling(3000);
      } else {
        // Sync completion: refetch immediately
        await refetch();
      }
    } catch (err) {
      setAdvanceError(err instanceof Error ? err.message : tc('errorOccurred'));
    } finally {
      setIsAdvancing(false);
    }
  }, [taskId, locale, refetch, startPolling, t, tc]);

  const activeFile = useMemo(() => {
    // The implement tab has no artifact file.
    if (!files || activeTab === 'implement') return null;
    return files[activeTab] ?? null;
  }, [files, activeTab]);

  const tabStatus = useMemo((): WorkflowTabStatus => {
    if (!files) return { research: false, question: false, plan: false, verify: false };
    return {
      research: files.research.exists,
      question: files.question.exists,
      plan: files.plan.exists,
      verify: files.verify.exists,
      // A blank body is no body: it must not add a tab.
      report: !!files.report?.exists && !!files.report.content?.trim(),
    };
  }, [files]);

  /**
   * Callback passed to CompactWorkflowSelector when complexity analysis completes.
   * Notifies parent only when mode is not manually overridden.
   *
   * @param analysis - The completed analysis result containing recommendedMode
   */
  const handleAnalysisComplete = useCallback(
    (analysis: { recommendedMode: WorkflowMode }) => {
      if (onWorkflowModeChange && !workflowModeOverride) {
        onWorkflowModeChange(analysis.recommendedMode, false);
      }
    },
    [onWorkflowModeChange, workflowModeOverride],
  );

  return {
    activeTab,
    setActiveTab,
    files,
    isLoading,
    error,
    refetch,
    workflowPath,
    verifyReview,
    verifyStop,
    postVerify,
    effectiveStatus,
    applyResolvedQuestionStatus,
    isAdvancing,
    advanceError,
    setAdvanceError,
    roles,
    autoComplexityAnalysis,
    isPolling,
    activeFile,
    tabStatus,
    handleAdvance,
    handleAnalysisComplete,
  };
}
