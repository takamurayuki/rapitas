'use client';
/**
 * RapiFloatBridge
 *
 * The main window's half of ラピ on the desktop, where she is drawn in a
 * window of her own laid over this one (#1535).
 *
 * Tells her window where the app is and which theme it shows, opens in-app
 * links and notes she was asked to open, and decides when she may be shown: never
 * on the pages without the app shell, and not while a dialog of this window
 * is open — it is drawn here, under her window, and she would sit on top of
 * it. Menus leave her be; the restart overlay leaves her in sight but out of
 * reach (`rapiPresenceOf`, #1541).
 *
 * "Not shown" is said in the location rather than by hiding her window:
 * showing a window again takes the keyboard from this one, which would
 * happen every time a dialog closed.
 *
 * Draws nothing. Not responsible for her window's position or click-through
 * — `rapi_float.rs` owns both.
 */
import { useEffect, useRef, useState } from 'react';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { isAppShellHidden } from '@/utils/app-shell';
import { rapiPresenceOf, useWebviewOcclusionStore } from '@/stores/webview-occlusion-store';
import {
  HELLO_EVENT,
  LOCATION_EVENT,
  NAVIGATE_EVENT,
  OPEN_NOTE_EVENT,
  RAPI_FLOAT_LABEL,
  VISIBILITY_EVENT,
  goalIdFromLocation,
  type MainLocation,
} from './rapi-float-protocol';
import { onTauriEvent, sendToWindow } from './tauri-bus';
import { useNoteStore } from '@/stores/note-store';
import { SPLIT_WIDTH_EVENT, applySplitWidth } from '../split/rapi-split-layout';
import { useMeasuredChromeBottom } from '../split/useChromeBottom';
import { useMeasuredCutouts } from '../split/rapi-cutouts';

/**
 * Whether the page shows the dark theme.
 *
 * Read from the document rather than `useDarkMode`: each caller of that hook
 * holds its own copy of the theme, so only the class on `<html>` follows
 * every change.
 */
function useDocumentDark(): boolean {
  const [dark, setDark] = useState(false);
  useEffect(() => {
    const root = document.documentElement;
    const read = () => setDark(root.classList.contains('dark'));
    read();
    const observer = new MutationObserver(read);
    observer.observe(root, { attributes: true, attributeFilter: ['class'] });
    return () => observer.disconnect();
  }, []);
  return dark;
}

/** Bridges the main window to her window. Renders nothing. */
export function RapiFloatBridge() {
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const router = useRouter();
  const dark = useDocumentDark();
  // NOTE: by kind, not by count. Any overlay used to hide her, so pressing
  // the bell or opening the side nav made her vanish (#1541).
  const presence = useWebviewOcclusionStore((s) => rapiPresenceOf(s.occluders));
  // Measured here: her window has no header to measure (2026-11-30).
  const chromeBottomPx = useMeasuredChromeBottom(true, pathname);
  // Menus open here, under her window: her split pane cuts them out.
  const cutouts = useMeasuredCutouts(true);
  const goalId = goalIdFromLocation(pathname, searchParams?.get('id') ?? null);

  const location: MainLocation = {
    pathname: pathname ?? '/',
    panelParam: searchParams?.get('panel') ?? null,
    ...(goalId !== undefined ? { goalId } : {}),
    dark,
    shown: !isAppShellHidden(pathname) && presence !== 'hidden',
    inert: presence === 'inert',
    ...(chromeBottomPx !== null ? { chromeBottomPx } : {}),
    ...(cutouts.length ? { cutouts } : {}),
  };
  const latest = useRef(location);
  latest.current = location;
  const key = JSON.stringify(location);

  // A main window that has just loaded may be a new frontend; her window
  // checks for that on this, as it does each time it is shown.
  useEffect(() => {
    sendToWindow(RAPI_FLOAT_LABEL, VISIBILITY_EVENT, true);
  }, []);

  useEffect(() => {
    sendToWindow(RAPI_FLOAT_LABEL, LOCATION_EVENT, latest.current);
  }, [key]);

  // Through a ref: `useRouter` may hand back a new object on each render,
  // and re-subscribing on every render would drop events in between.
  const routerRef = useRef(router);
  routerRef.current = router;
  useEffect(() => {
    const offHello = onTauriEvent(HELLO_EVENT, () => {
      sendToWindow(RAPI_FLOAT_LABEL, LOCATION_EVENT, latest.current);
    });
    const offNavigate = onTauriEvent<string>(NAVIGATE_EVENT, (path) => {
      if (typeof path === 'string' && path.startsWith('/')) routerRef.current.push(path);
    });
    // A note chip under her reply: chosen in this window's store, then shown.
    const offOpenNote = onTauriEvent<string>(OPEN_NOTE_EVENT, (noteId) => {
      if (typeof noteId !== 'string' || noteId === '') return;
      useNoteStore.getState().setCurrentNote(noteId);
      routerRef.current.push('/notes');
    });
    // Her split pane is drawn in her window over this one; the page here
    // leaves it the room, or the pane would cover the page's right side.
    const offSplit = onTauriEvent<number>(SPLIT_WIDTH_EVENT, (width) => {
      applySplitWidth(typeof width === 'number' ? width : 0);
    });
    return () => {
      offHello();
      offNavigate();
      offOpenNote();
      offSplit();
      applySplitWidth(0);
    };
  }, []);

  return null;
}
