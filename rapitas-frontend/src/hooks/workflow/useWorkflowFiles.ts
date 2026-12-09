'use client';

import { readPostVerify } from '@/types/verify-delivery';
import { usePostVerifyStore } from '@/stores/post-verify-store';
import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { useTranslations } from 'next-intl';
import type { WorkflowFile, WorkflowStatus, WorkflowPathInfo } from '@/types';
import { API_BASE_URL } from '@/utils/api';
import { sharedEventSource } from '@/lib/sse/shared-event-source';
import { isPollHidden, resolvePollInterval, usePollHidden } from '@/hooks/common/poll-interval';
import type {
  VerifyReviewState,
  VerifyStopState,
} from '@/components/workflow/viewer/verify-review';

/**
 * SSE events that mean this task's workflow files or status may have changed:
 * runner phase changes, queue-item updates, and plain task updates (status /
 * workflowStatus writes outside the runner). All arrive on the app's single
 * `*` subscription.
 */
const WORKFLOW_CHANGE_EVENTS = ['phase_transition', 'item_update', 'task_updated'] as const;

/**
 * Refresh interval while `in_progress`, or while a post-verify stage runs after
 * `verify_done`: both start and end without a broadcast (task 1688).
 */
const REVIEW_REFRESH_MS = 10_000;

export type WorkflowFilesData = {
  research: WorkflowFile;
  question: WorkflowFile;
  plan: WorkflowFile;
  verify: WorkflowFile;
  /** Body of a report task; optional so a response without it still reads. */
  report?: WorkflowFile;
};

function fileContentEqual(a: WorkflowFile, b: WorkflowFile): boolean {
  return (
    a.exists === b.exists &&
    a.content === b.content &&
    a.lastModified === b.lastModified &&
    a.size === b.size
  );
}

/**
 * True when every file type is byte-identical between two poll results.
 * Lets the 3s poll skip `setFiles` entirely when nothing changed, so
 * downstream consumers (MarkdownView, mermaid diagrams) don't re-render on a
 * new-but-equal object reference every tick.
 */
function filesDataEqual(a: WorkflowFilesData, b: WorkflowFilesData): boolean {
  return (
    fileContentEqual(a.research, b.research) &&
    fileContentEqual(a.question, b.question) &&
    fileContentEqual(a.plan, b.plan) &&
    fileContentEqual(a.verify, b.verify) &&
    (a.report && b.report ? fileContentEqual(a.report, b.report) : a.report === b.report)
  );
}

export function useWorkflowFiles(taskId: number | null) {
  const t = useTranslations('common');
  const [files, setFiles] = useState<WorkflowFilesData | null>(null);
  const [workflowStatus, setWorkflowStatus] = useState<WorkflowStatus | null>(null);
  const [workflowPath, setWorkflowPath] = useState<WorkflowPathInfo | null>(null);
  const [verifyReview, setVerifyReview] = useState<VerifyReviewState | null>(null);
  const [verifyStop, setVerifyStop] = useState<VerifyStopState | null>(null);
  const [postVerify, setPostVerify] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const isInitialFetch = useRef(true);
  const inFlightTasks = useRef(new Set<number>());
  const pendingTasks = useRef(new Set<number>());
  // Bumped on task change and unmount: a response that started before is dropped.
  const generation = useRef(0);

  const fetchFiles = useCallback(
    async function readFiles(refreshAfterFlight = false): Promise<void> {
      if (!taskId) return;
      if (inFlightTasks.current.has(taskId)) {
        // SSEが示す更新は捨てず、取得終了後に再確認する。復帰の重複は待ち合わせだけ。
        if (refreshAfterFlight) pendingTasks.current.add(taskId);
        return;
      }
      inFlightTasks.current.add(taskId);
      const startedIn = generation.current;

      // NOTE: Show loading only on initial fetch (keep previous data during refetch)
      if (isInitialFetch.current) {
        setIsLoading(true);
      }
      setError(null);

      try {
        // no-store so polled refetches always get the agent's latest md writes
        // (never a cached response).
        const res = await fetch(`${API_BASE_URL}/workflow/tasks/${taskId}/files`, {
          cache: 'no-store',
        });
        if (!res.ok) {
          throw new Error(`HTTP ${res.status}`);
        }
        const data = await res.json();
        // NOTE: A reply for a task we left (or an unmounted viewer) must not write state or the shared store.
        if (startedIn !== generation.current) return;
        const nextFiles: WorkflowFilesData = {
          research: data.research,
          question: data.question,
          plan: data.plan,
          verify: data.verify,
          report: data.report,
        };
        setFiles((prev) => (prev && filesDataEqual(prev, nextFiles) ? prev : nextFiles));
        setWorkflowStatus(data.workflowStatus || null);
        setWorkflowPath(data.path || null);
        setVerifyReview(data.verifyReview ?? null);
        setVerifyStop(data.verifyStop ?? null);
        // NOTE: Read from the same response: no extra request for the post-verify word.
        const nextPostVerify = readPostVerify(data.postVerify);
        setPostVerify(nextPostVerify);
        usePostVerifyStore.getState().set(taskId, nextPostVerify);
      } catch (err) {
        if (startedIn !== generation.current) return;
        setError(err instanceof Error ? err.message : t('useWorkflowFiles.fetchFailed'));
      } finally {
        inFlightTasks.current.delete(taskId);
        setIsLoading(false);
        isInitialFetch.current = false;
        if (pendingTasks.current.delete(taskId)) void readFiles();
      }
    },
    [taskId, t],
  );

  // Reset to initial fetch when taskId changes
  useEffect(() => {
    generation.current += 1;
    isInitialFetch.current = true;
    setFiles(null);
    setWorkflowStatus(null);
    setWorkflowPath(null);
    setVerifyReview(null);
    setVerifyStop(null);
    setPostVerify(null);
    // NOTE: Asks for a re-read when a request for this task is already in flight. That
    // request belongs to the run before this one (React's dev StrictMode runs the effect
    // twice on mount) and its reply is dropped as stale; without the re-read the files
    // never arrived and the research and plan tabs stayed empty (task 1871, 2026-12-10).
    void fetchFiles(true);
    const pending = pendingTasks.current;
    return () => {
      generation.current += 1;
      if (taskId) pending.delete(taskId);
      // NOTE: A word kept after the viewer is gone would stay in a later run-log header.
      if (taskId) usePostVerifyStore.getState().set(taskId, null);
    };
  }, [fetchFiles, taskId]);

  // Live status: the header badge and approval flow read `workflowStatus` from
  // this hook, but until now it was fetched once per taskId, so a phase change
  // made by the agent only showed after the page was reopened. Refetch on the
  // task-scoped SSE events instead of adding another poller (the viewer and
  // the task loader already poll as fallbacks while SSE is down).
  useEffect(() => {
    if (!taskId) return;
    const onTaskEvent = (event: MessageEvent) => {
      try {
        const data = JSON.parse(event.data) as { taskId?: number };
        if (data?.taskId === taskId) void fetchFiles(true);
      } catch {
        // Malformed payload — ignore; the next event or fallback poll catches up.
      }
    };
    const unsubscribes = WORKFLOW_CHANGE_EVENTS.map((type) =>
      sharedEventSource.subscribe(type, onTaskEvent),
    );
    return () => unsubscribes.forEach((unsubscribe) => unsubscribe());
  }, [taskId, fetchFiles]);

  const hidden = usePollHidden();
  const wasHidden = useRef(false);
  const needsRefresh =
    workflowStatus === 'in_progress' || (workflowStatus === 'verify_done' && !!verifyReview);
  useEffect(() => {
    if (!needsRefresh) return;
    // Return from the background: catch up now instead of at the next tick.
    if (wasHidden.current && !hidden) void fetchFiles();
    wasHidden.current = hidden;
    const timer = setInterval(
      () => {
        if (!isPollHidden()) void fetchFiles();
      },
      resolvePollInterval(REVIEW_REFRESH_MS, hidden),
    );
    return () => clearInterval(timer);
  }, [needsRefresh, fetchFiles, hidden]);

  const hasAnyFile = useMemo(() => {
    if (!files) return false;
    return (
      files.research.exists ||
      files.question.exists ||
      files.plan.exists ||
      files.verify.exists ||
      !!files.report?.exists
    );
  }, [files]);

  return {
    files,
    workflowStatus,
    workflowPath,
    verifyReview,
    verifyStop,
    postVerify,
    isLoading,
    error,
    refetch: fetchFiles,
    hasAnyFile,
  };
}
