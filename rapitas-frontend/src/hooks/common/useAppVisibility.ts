'use client';

import { useEffect, useSyncExternalStore } from 'react';
import { getAppHidden, setAppHidden, subscribeAppHidden } from './app-visibility-store';
import { VISIBILITY_COMMAND, VISIBILITY_EVENT, toHidden } from './window-visibility';

/**
 * useAppVisibility
 *
 * Reflects the desktop's verdict on THIS window (minimized, hidden, or fully
 * covered — `window_visibility.rs`) into the app-visibility-store. WebView2
 * occlusion is disabled to work around a black-screen bug, so
 * document.visibilityState stays 'visible' even while unseen and is not used.
 * The state is also asked for once subscribed and on focus, so a missed event
 * cannot leave animations paused; a failed query counts as shown. No-ops
 * outside Tauri.
 *
 * @returns Whether this window is currently unseen / このウィンドウが現在見えていないかどうか
 */
export function useAppVisibility(): boolean {
  useEffect(() => {
    if (typeof window === 'undefined' || !('__TAURI_INTERNALS__' in window)) return;

    let unlisten: (() => void) | undefined;
    let cancelled = false;
    let revision = 0;
    let reconcile: (() => void) | undefined;

    (async () => {
      const { listen } = await import('@tauri-apps/api/event');
      const { invoke } = await import('@tauri-apps/api/core');
      const { getCurrentWindow } = await import('@tauri-apps/api/window');
      if (cancelled) return;
      const { label } = getCurrentWindow();
      const fn = await listen<unknown>(VISIBILITY_EVENT, (event) => {
        if (cancelled) return;
        const hidden = toHidden(event.payload, label);
        // Another window's event must not discard this window's pending query.
        if (hidden === null) return;
        revision += 1;
        setAppHidden(hidden);
      });
      if (cancelled) {
        fn();
        return;
      }
      unlisten = fn;
      reconcile = () => {
        const requestRevision = ++revision;
        // A later event/query wins over a slow native response.
        const apply = (hidden: boolean) => {
          if (!cancelled && revision === requestRevision) setAppHidden(hidden);
        };
        void invoke<unknown>(VISIBILITY_COMMAND)
          .then((answer) => apply(toHidden(answer, label) ?? false))
          // Shown is the safe side: freezing a visible screen is the worse error.
          .catch(() => apply(false));
      };
      window.addEventListener('focus', reconcile);
      reconcile();
    })().catch(() => {
      // An unavailable native bridge must not reject the React effect.
    });

    return () => {
      cancelled = true;
      if (reconcile) window.removeEventListener('focus', reconcile);
      unlisten?.();
    };
  }, []);

  return useSyncExternalStore(subscribeAppHidden, getAppHidden, () => false);
}
