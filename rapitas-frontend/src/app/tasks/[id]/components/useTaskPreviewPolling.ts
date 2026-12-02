/**
 * useTaskPreviewPolling
 *
 * The two timers of the task preview: status re-checks while 'starting' (2 s)
 * and screenshot refreshes while 'active' (3 s). Both stretch while rapitas is
 * in the background and run once on return. Not responsible for starting or
 * stopping the session — see useTaskPreview.
 */
import {
  useEffect,
  useRef,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from 'react';
import { API_BASE_URL } from '@/utils/api';
import { resolvePollInterval, usePollHidden } from '@/hooks/common/poll-interval';
import type { PreviewState } from './useTaskPreview';

/** How often to re-fetch the screenshot while the preview is active. */
const SCREENSHOT_INTERVAL_MS = 3_000;
/** How often to re-check status while 'starting', to settle a start attempt this page has no direct connection to. */
const STATUS_POLL_MS = 2_000;

interface Params {
  taskId: number;
  phase: PreviewState['phase'];
  /** Bumped by handleStart/handleStop; a stale poll response is dropped / 古い応答を捨てるための世代 */
  requestIdRef: MutableRefObject<number>;
  setState: Dispatch<SetStateAction<PreviewState>>;
  fetchScreenshot: () => Promise<void>;
}

/**
 * Run the status and screenshot polls for the current preview phase.
 *
 * @param params - Task, phase and the callbacks the polls drive / 対象・段階・コールバック
 */
export function useTaskPreviewPolling({
  taskId,
  phase,
  requestIdRef,
  setState,
  fetchScreenshot,
}: Params): void {
  const hidden = usePollHidden();
  const wasHidden = useRef<boolean | null>(null);
  const wasStatusHidden = useRef(false);
  const statusInFlight = useRef(false);

  // While 'starting', poll status until it settles — covers a page reload that
  // landed mid-start, whose fresh JS context has no connection to the original
  // request. Guarded by requestIdRef so a Stop clicked meanwhile isn't
  // clobbered by a stale response; the functional setState only moves
  // 'starting' so a response that lands after handleStart's own is ignored.
  useEffect(() => {
    if (phase !== 'starting') {
      wasStatusHidden.current = hidden;
      return;
    }
    const myRequestId = requestIdRef.current;
    const check = async () => {
      if (statusInFlight.current) return;
      statusInFlight.current = true;
      try {
        const res = await fetch(`${API_BASE_URL}/tasks/${taskId}/preview/status`);
        if (!res.ok || myRequestId !== requestIdRef.current) return;
        const body = (await res.json()) as { active: boolean; url?: string; pending?: boolean };
        if (myRequestId !== requestIdRef.current) return;
        if (body.active && body.url) {
          const { url } = body;
          setState((prev) => (prev.phase === 'starting' ? { phase: 'active', url } : prev));
        } else if (!body.pending) {
          // The attempt finished (failed) while this page wasn't watching it —
          // just stop showing a "starting" spinner for an attempt that's over.
          setState((prev) => (prev.phase === 'starting' ? { phase: 'idle' } : prev));
        }
      } catch {
        /* transient — keep polling */
      } finally {
        statusInFlight.current = false;
      }
    };
    if (wasStatusHidden.current && !hidden) void check();
    wasStatusHidden.current = hidden;
    const poll = setInterval(check, resolvePollInterval(STATUS_POLL_MS, hidden));
    return () => clearInterval(poll);
  }, [phase, taskId, hidden, requestIdRef, setState]);

  // Poll screenshots while active. Fetch on entering 'active' and on return
  // from the background; going to the background only re-arms the timer.
  useEffect(() => {
    if (phase !== 'active') {
      wasHidden.current = null;
      return;
    }
    if (wasHidden.current === null || (wasHidden.current && !hidden)) void fetchScreenshot();
    wasHidden.current = hidden;
    const poll = setInterval(fetchScreenshot, resolvePollInterval(SCREENSHOT_INTERVAL_MS, hidden));
    return () => clearInterval(poll);
  }, [phase, hidden, fetchScreenshot]);
}
