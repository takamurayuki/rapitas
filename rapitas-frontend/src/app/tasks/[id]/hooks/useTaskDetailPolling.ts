/**
 * useTaskDetailPolling
 *
 * Re-fetches the task shown on the detail page every 5 s while its workflow is
 * active, so the header status follows changes made outside this tab. The
 * interval is stretched while rapitas is in the background and one refresh
 * runs on return. Not responsible for the initial load — see useTaskDetailData.
 */
import { useEffect, useRef } from 'react';
import { resolvePollInterval, usePollHidden } from '@/hooks/common/poll-interval';

/** Poll interval while the task is visible (ms). */
const TASK_REFRESH_MS = 5000;

const ACTIVE_WORKFLOW_STATUSES = new Set([
  'draft',
  'research_done',
  'plan_created',
  'plan_approved',
  'in_progress',
  'awaiting_question',
]);

interface Params {
  resolvedTaskId: string | null | undefined;
  /** False until the first task has loaded / タスクの初回取得済みか */
  hasTask: boolean;
  workflowStatus: string | null | undefined;
  isAgentExecuting: boolean;
  refreshTask: () => Promise<void>;
}

/**
 * Keep `task` live while the workflow is active.
 *
 * @param params - Task identity, workflow state and the refresh callback / 対象と状態と更新関数
 */
export function useTaskDetailPolling({
  resolvedTaskId,
  hasTask,
  workflowStatus,
  isAgentExecuting,
  refreshTask,
}: Params): void {
  const hidden = usePollHidden();
  const wasHidden = useRef(false);
  // refreshTask is a closure over resolvedTaskId; reading it through a ref keeps
  // the timer from being re-armed on every render.
  const refreshRef = useRef(refreshTask);
  refreshRef.current = refreshTask;

  useEffect(() => {
    if (!resolvedTaskId || !hasTask) return;
    const isTerminal = workflowStatus === 'completed' || workflowStatus === 'verify_done';
    const shouldPoll =
      !isTerminal &&
      (isAgentExecuting || (!!workflowStatus && ACTIVE_WORKFLOW_STATUSES.has(workflowStatus)));
    if (!shouldPoll) return;
    // Return from the background: catch up now instead of at the next tick.
    if (wasHidden.current && !hidden) void refreshRef.current();
    wasHidden.current = hidden;
    const interval = setInterval(
      () => void refreshRef.current(),
      resolvePollInterval(TASK_REFRESH_MS, hidden),
    );
    return () => clearInterval(interval);
  }, [resolvedTaskId, hasTask, workflowStatus, isAgentExecuting, hidden]);
}
