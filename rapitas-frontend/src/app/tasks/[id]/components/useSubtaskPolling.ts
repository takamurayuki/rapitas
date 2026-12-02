/**
 * useSubtaskPolling
 *
 * Refreshes the parent task every 15 s while an execution is running, to pick
 * up newly created subtasks and their status changes (todo, in-progress,
 * done). Stretched while rapitas is in the background, with one refresh on
 * return. Not responsible for the live execution log — that is
 * useExecutionPolling.
 */
import { useEffect, useRef } from 'react';
import type { Task } from '@/types';
import { API_BASE_URL } from '@/utils/api';
import { useTaskCacheStore } from '@/stores/task-cache-store';
import { resolvePollInterval, usePollHidden } from '@/hooks/common/poll-interval';

// NOTE: 15 s, not 5 s — this poll is for subtask discovery and status badges,
// and a tripled fetch rate caused noticeable backend load during parallel auto-run.
const SUBTASK_POLL_MS = 15_000;

interface Params {
  /** Whether an execution (single or parallel) is running / 実行中か */
  active: boolean;
  taskId: number;
  resolvedTaskId: string | number | null | undefined;
  setTask: React.Dispatch<React.SetStateAction<Task | null>>;
}

/**
 * Poll the parent task while an execution is running.
 *
 * @param params - Activity flag, task ids and the task setter / 実行中フラグ・ID・setter
 */
export function useSubtaskPolling({ active, taskId, resolvedTaskId, setTask }: Params): void {
  const hidden = usePollHidden();
  const wasHidden = useRef(false);

  useEffect(() => {
    if (!active) return;
    const refresh = async () => {
      try {
        const res = await fetch(`${API_BASE_URL}/tasks/${resolvedTaskId}`);
        if (res.ok) {
          const freshTask = (await res.json()) as Task;
          setTask(freshTask);
          // Sync the list cache so agent-created subtasks surface on the
          // parent's card during the run without a reload.
          useTaskCacheStore.getState().updateTaskLocally(taskId, freshTask);
        }
      } catch {
        /* non-critical */
      }
    };
    // Return from the background: catch up now instead of at the next tick.
    if (wasHidden.current && !hidden) void refresh();
    wasHidden.current = hidden;
    const id = setInterval(() => void refresh(), resolvePollInterval(SUBTASK_POLL_MS, hidden));
    return () => clearInterval(id);
  }, [active, hidden, resolvedTaskId, setTask, taskId]);
}
