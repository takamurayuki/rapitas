'use client';
/**
 * useHomeStateSync
 *
 * Calls a fetcher when the server's `home_state` change signal says its data
 * moved, and polls at a long interval only while that signal is not arriving.
 * Not responsible for the first load or the refresh on return from the
 * background — each caller owns those.
 */
import { useEffect, useRef } from 'react';
import { sharedEventSource } from '@/lib/sse/shared-event-source';
import { isPollHidden, resolvePollInterval } from '../poll-interval';
import { subscribeAppHidden } from '../app-visibility-store';

/** A part of the server state that has its own change hash. */
export type HomeStateTopic = 'tasks' | 'executions';

/** Poll interval while the signal is not arriving (ms). */
export const HOME_STATE_FALLBACK_MS = 30_000;

/** Silence after which the signal counts as lost; the server repeats it every 15 s. */
export const HOME_STATE_STALE_MS = 45_000;

type Signal = Record<HomeStateTopic, string>;

interface Options {
  /** Topics whose change triggers a fetch / 取り直しの対象 */
  topics: readonly HomeStateTopic[];
  /** False → no subscription and no timer / 無効化 */
  enabled?: boolean;
  /** Identity of what is being fetched; a change discards confirmed values / 取得対象の識別子 */
  resetKey?: unknown;
  /** Poll interval while the signal is lost (ms) / 切断時の間隔 */
  fallbackMs?: number;
}

function parseSignal(raw: unknown): Signal | null {
  try {
    const data = JSON.parse(String(raw)) as Partial<Signal> | null;
    if (typeof data?.tasks !== 'string' || typeof data.executions !== 'string') return null;
    return { tasks: data.tasks, executions: data.executions };
  } catch {
    return null;
  }
}

/**
 * Keep a fetched value current through the change signal.
 *
 * @param refetch - Fetches the data; false or a rejection means "not applied" / 取得処理（false は未反映）
 * @param options - Topics, enablement and fallback interval / 対象と間隔
 */
export function useHomeStateSync(
  refetch: () => unknown,
  { topics, enabled = true, resetKey, fallbackMs = HOME_STATE_FALLBACK_MS }: Options,
): void {
  const refetchRef = useRef(refetch);
  useEffect(() => {
    refetchRef.current = refetch;
  }, [refetch]);
  // The array is a new literal on every render; its content is what matters.
  const topicKey = topics.join(',');

  useEffect(() => {
    if (!enabled) return;
    const watched = topicKey.split(',') as HomeStateTopic[];
    let latest: Signal | null = null;
    // Values the shown data is known to include; null → nothing confirmed.
    let confirmed: Signal | null = null;
    let inFlight: { target: Signal | null } | null = null;
    let again = false;
    let live = false;
    let disposed = false;
    let fallbackTimer: ReturnType<typeof setInterval> | null = null;
    let staleTimer: ReturnType<typeof setTimeout> | null = null;

    const run = async () => {
      // Hidden: ask nothing and keep the value unconfirmed for later.
      if (disposed || isPollHidden()) return;
      if (inFlight) {
        // One more call afterwards, so an older response cannot be the last word.
        again = true;
        return;
      }
      const current = { target: latest };
      inFlight = current;
      let applied = false;
      try {
        applied = (await refetchRef.current()) !== false;
      } catch {
        // Left unconfirmed; the next repeated signal retries.
      }
      inFlight = null;
      if (applied && current.target) confirmed = current.target;
      if (again) {
        again = false;
        void run();
      }
    };

    // Stretched while backgrounded; re-armed whenever visibility flips.
    const armFallback = () => {
      if (fallbackTimer) clearInterval(fallbackTimer);
      fallbackTimer = setInterval(
        () => void run(),
        resolvePollInterval(fallbackMs, isPollHidden()),
      );
    };
    const stopFallback = () => {
      if (fallbackTimer) clearInterval(fallbackTimer);
      fallbackTimer = null;
    };
    const loseSignal = () => {
      live = false;
      if (staleTimer) clearTimeout(staleTimer);
      staleTimer = null;
      if (!fallbackTimer) armFallback();
    };

    const onSignal = (event: MessageEvent) => {
      const signal = parseSignal(event.data);
      if (!signal) return;
      latest = signal;
      if (!live) {
        // First signal, or back after a gap: anything may have changed.
        live = true;
        confirmed = null;
        stopFallback();
      }
      if (staleTimer) clearTimeout(staleTimer);
      staleTimer = setTimeout(loseSignal, HOME_STATE_STALE_MS);
      const base = inFlight ? inFlight.target : confirmed;
      if (watched.some((topic) => signal[topic] !== base?.[topic])) void run();
    };

    const rearmOnVisibility = () => {
      if (fallbackTimer) armFallback();
    };
    loseSignal();
    const unsubscribe: Array<() => void> = [subscribeAppHidden(rearmOnVisibility)];
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', rearmOnVisibility);
      unsubscribe.push(() => document.removeEventListener('visibilitychange', rearmOnVisibility));
    }
    // jsdom and other non-browser hosts have no EventSource: keep polling there.
    if (typeof EventSource !== 'undefined') {
      unsubscribe.push(
        sharedEventSource.subscribe('home_state', onSignal),
        sharedEventSource.onConnectionChange((connected) => {
          if (!connected && live) loseSignal();
        }),
      );
    }

    return () => {
      disposed = true;
      stopFallback();
      if (staleTimer) clearTimeout(staleTimer);
      for (const off of unsubscribe) off();
    };
  }, [enabled, topicKey, resetKey, fallbackMs]);
}
