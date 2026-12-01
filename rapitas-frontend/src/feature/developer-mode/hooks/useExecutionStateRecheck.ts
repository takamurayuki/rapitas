/**
 * useExecutionStateRecheck
 *
 * Re-checks the task's execution state every 5 s while no live execution is
 * tracked, so a run started outside this tab is picked up without a reload.
 * Stretched while rapitas is in the background, with one re-check on return.
 * Not responsible for the restore itself — see useDeveloperMode.
 */
import { useEffect, useRef } from 'react';
import { resolvePollInterval, usePollHidden } from '@/hooks/common/poll-interval';

/** Re-check interval while visible (ms). */
const RECHECK_MS = 5000;

interface Params {
  /** False while a live execution is tracked or the first restore is running / 再確認が不要な間は false */
  enabled: boolean;
  restore: () => Promise<unknown>;
}

/**
 * Periodically call `restore` while `enabled`.
 *
 * NOTE: once isExecuting flips true, useAgentExecution's own SSE/polling takes
 * over live tracking of that session, so the re-check stops.
 *
 * @param params - Enablement flag and the restore callback / 有効フラグと復元関数
 */
export function useExecutionStateRecheck({ enabled, restore }: Params): void {
  const hidden = usePollHidden();
  const wasHidden = useRef(false);
  const inFlight = useRef(false);
  // restore is a closure over taskId; a ref keeps the timer from re-arming per render.
  const restoreRef = useRef(restore);
  restoreRef.current = restore;

  useEffect(() => {
    if (!enabled) return;
    const run = async () => {
      if (inFlight.current) return;
      inFlight.current = true;
      try {
        await restoreRef.current();
      } catch {
        // 既存の方針どおり、次の周期で再試行する。
      } finally {
        inFlight.current = false;
      }
    };
    // Return from the background: catch up now instead of at the next tick.
    if (wasHidden.current && !hidden) run();
    wasHidden.current = hidden;
    const interval = setInterval(run, resolvePollInterval(RECHECK_MS, hidden));
    return () => clearInterval(interval);
  }, [enabled, hidden]);
}
