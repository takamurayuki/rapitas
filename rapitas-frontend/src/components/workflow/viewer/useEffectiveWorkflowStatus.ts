'use client';
// useEffectiveWorkflowStatus

import { useState, useEffect, useCallback } from 'react';
import type { WorkflowStatus } from '@/types';

const STATUS_ORDER: Record<string, number> = {
  draft: 0,
  research_done: 1,
  plan_created: 2,
  plan_approved: 3,
  in_progress: 4,
  verify_done: 5,
  completed: 6,
};

interface EffectiveStatusInput {
  taskId: number;
  workflowStatus?: WorkflowStatus | null;
  fetchedStatus?: WorkflowStatus | null;
}

/**
 * Reconcile the parent's status prop, the fetched status and a just-confirmed
 * question answer into one effective status.
 *
 * @param input - Task id and both status sources / タスクIDと2つの状態
 * @returns The effective status and the answer-resolution setter / 実効状態と確定関数
 */
export function useEffectiveWorkflowStatus({
  taskId,
  workflowStatus,
  fetchedStatus,
}: EffectiveStatusInput) {
  // A confirmed answer can move backwards. Once fetching catches up, ignore
  // the pre-answer parent prop until it also changes; otherwise unpinning
  // immediately resurrects the stale higher-ranked state (task 902).
  const [questionResolution, setQuestionResolution] = useState<{
    taskId: number;
    status: WorkflowStatus;
    fetchedBefore: WorkflowStatus | null;
    propBefore: WorkflowStatus | null | undefined;
    pendingFetch: boolean;
  } | null>(null);

  const applyResolvedQuestionStatus = useCallback(
    (toStatus: WorkflowStatus) => {
      setQuestionResolution({
        taskId,
        status: toStatus,
        fetchedBefore: fetchedStatus ?? null,
        propBefore: workflowStatus,
        pendingFetch: true,
      });
    },
    [taskId, fetchedStatus, workflowStatus],
  );

  useEffect(() => {
    if (!questionResolution) return;
    if (questionResolution.taskId !== taskId) {
      setQuestionResolution(null);
    } else if (
      questionResolution.pendingFetch &&
      fetchedStatus &&
      (fetchedStatus === questionResolution.status ||
        fetchedStatus !== questionResolution.fetchedBefore)
    ) {
      setQuestionResolution({ ...questionResolution, pendingFetch: false });
    } else if (
      !questionResolution.pendingFetch &&
      workflowStatus !== questionResolution.propBefore
    ) {
      setQuestionResolution(null);
    }
  }, [taskId, fetchedStatus, workflowStatus, questionResolution]);

  // Effective status: reflects prop updates immediately without waiting for fetch to catch up
  // Uses prop when it's ahead based on StatusOrder comparison
  const effectiveStatus = (() => {
    if (questionResolution?.taskId === taskId) {
      if (questionResolution.pendingFetch) return questionResolution.status;
      if (workflowStatus === questionResolution.propBefore) {
        return fetchedStatus ?? questionResolution.status;
      }
    }
    if (!fetchedStatus && !workflowStatus) return null;
    if (!fetchedStatus) return workflowStatus || null;
    if (!workflowStatus) return fetchedStatus;
    const propOrder = STATUS_ORDER[workflowStatus] ?? -1;
    const fetchOrder = STATUS_ORDER[fetchedStatus] ?? -1;
    return propOrder >= fetchOrder ? workflowStatus : fetchedStatus;
  })();

  return { effectiveStatus, applyResolvedQuestionStatus };
}
