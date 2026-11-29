/**
 * useSelectedTaskStatus
 *
 * Reads GET /tasks/:id for a non-head task so the strip can draw its phase;
 * activeTasks carries no workflow state. Not used for the head task.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { API_BASE_URL } from '@/utils/api';
import { getAppHidden, subscribeAppHidden } from '@/hooks/common/app-visibility-store';
import { useHomeStateSync } from '@/hooks/common/home-state-sync';
import { isPollHidden } from '@/hooks/common/poll-interval';
import { useOnVisible } from '@/hooks/common/useOnVisible';

interface TaskStatus {
  workflowStatus: string | null;
  workflowMode: string | null;
}

/**
 * @param taskId - Task to watch, or null to do nothing / 取得対象
 * @returns Its latest status, or null before the first success / 最新の状態
 */
export function useSelectedTaskStatus(taskId: number | null): TaskStatus | null {
  const [result, setResult] = useState<(TaskStatus & { id: number }) | null>(null);

  const controllerRef = useRef<AbortController | null>(null);
  const requestVersionRef = useRef(0);

  const load = useCallback(async () => {
    const controller = controllerRef.current;
    if (taskId === null || !controller || controller.signal.aborted) return false;
    // Nothing is asked while backgrounded; the return handlers below catch up.
    if (isPollHidden()) return false;
    const requestVersion = ++requestVersionRef.current;
    try {
      const res = await fetch(API_BASE_URL + '/tasks/' + taskId, { signal: controller.signal });
      if (!res.ok) return false;
      const json = await res.json();
      // 選択変更・アンマウント後に届いた応答は現在の成功値を上書きしない。
      // 初回・復帰・通知の全経路で、後から開始した取得を優先する。
      if (controller.signal.aborted || requestVersion !== requestVersionRef.current) return false;
      setResult({
        id: taskId,
        workflowStatus: json.workflowStatus ?? null,
        workflowMode: json.workflowMode ?? null,
      });
      return true;
    } catch {
      return false; // keep the last good value; the next signal or poll retries
    }
  }, [taskId]);

  useEffect(() => {
    if (taskId === null) return;
    const controller = new AbortController();
    controllerRef.current = controller;
    void load();
    return () => controller.abort();
  }, [taskId, load]);

  useHomeStateSync(load, { topics: ['tasks'], enabled: taskId !== null, resetKey: taskId });

  // visibilitychange does not fire on restore from minimize, hence both.
  useOnVisible(() => void load());
  useEffect(
    () =>
      subscribeAppHidden(() => {
        if (!getAppHidden()) void load();
      }),
    [load],
  );

  // A result for another task (selection changed) is never shown.
  return taskId !== null && result?.id === taskId ? result : null;
}
