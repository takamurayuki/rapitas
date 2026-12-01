/**
 * useCliReprobeOnRunEnd
 *
 * Forces a CLI availability probe the moment this task's agent run ends, and
 * exposes the same probe for manual calls. Not responsible for the initial
 * availability read — see useTaskDetailData.
 */
import { useCallback, useEffect, useRef } from 'react';
import { apiFetch } from '@/lib/api-client';
import { useExecutionStateStore } from '@/stores/execution-state-store';
import { createLogger } from '@/lib/logger';
import type { CliAvailability } from '@/feature/developer-mode/components/ai-accordion-panel/ExecutionCapabilityGuide';

const logger = createLogger('useCliReprobeOnRunEnd');

/**
 * @param resolvedTaskId - Task whose run end triggers the probe / 対象タスクID
 * @param setCliAvailability - Receives the fresh probe result / 結果の setter
 * @returns The forced probe and whether this task is executing / 再確認関数と実行中フラグ
 */
export function useCliReprobeOnRunEnd(
  resolvedTaskId: string | null | undefined,
  setCliAvailability: (value: CliAvailability | null) => void,
): { refetchCliAvailability: () => Promise<void>; isAgentExecuting: boolean } {
  // refresh=1 forces the backend to re-probe and invalidate its cache; skipCache
  // bypasses the 60s client cache so the fresh result is applied immediately.
  const refetchCliAvailability = useCallback(async () => {
    try {
      const data = await apiFetch<CliAvailability>('/agent-availability?cliOnly=1&refresh=1', {
        skipCache: true,
      });
      setCliAvailability(data);
    } catch (err) {
      logger.error('Failed to refresh CLI availability:', err);
    }
  }, [setCliAvailability]);

  // Re-probe the CLI the moment THIS task's agent run ends. The probe can time
  // out under the run's CPU load and cache `available:false`, which disables the
  // run button; once the CPU frees up a forced re-probe corrects it.
  const numericTaskId = resolvedTaskId ? parseInt(resolvedTaskId, 10) : NaN;
  const isAgentExecuting = useExecutionStateStore((s) =>
    Number.isNaN(numericTaskId) ? false : s.isTaskExecuting(numericTaskId),
  );
  const wasExecutingRef = useRef(false);
  useEffect(() => {
    if (wasExecutingRef.current && !isAgentExecuting) {
      void refetchCliAvailability();
    }
    wasExecutingRef.current = isAgentExecuting;
  }, [isAgentExecuting, refetchCliAvailability]);

  return { refetchCliAvailability, isAgentExecuting };
}
