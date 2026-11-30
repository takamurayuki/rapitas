'use client';
/**
 * useRapiSplitMode
 *
 * Whether ラピ is shown as a split pane instead of floating, remembered across
 * reloads, and the page's room for the pane kept in step with it.
 *
 * Remembered in localStorage as a convenience only: a private window or
 * blocked storage just starts floating, and nothing breaks.
 */
import { useCallback, useEffect, useState } from 'react';
import { useRapiEnvironment } from '../float/rapi-environment';
import { sendToWindow } from '../float/tauri-bus';
import { RAPI_SPLIT_WIDTH_PX, SPLIT_WIDTH_EVENT, applySplitWidth } from './rapi-split-layout';

const STORAGE_KEY = 'rapitas.rapi.splitView';

function readStored(): boolean {
  try {
    return window.localStorage.getItem(STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

function store(split: boolean): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, split ? '1' : '0');
  } catch {
    // Storage unavailable: the choice lasts until the page reloads.
  }
}

/**
 * @returns Whether the split view is on, and a setter that also remembers it / 分割表示かどうかと切り替え
 */
export function useRapiSplitMode(): [boolean, (split: boolean) => void] {
  // Read after mount: the server render has no storage, and reading on the
  // first render would make the two renders disagree.
  const [split, setSplitState] = useState(false);
  useEffect(() => setSplitState(readStored()), []);

  const floating = !!useRapiEnvironment()?.floating;
  useEffect(() => {
    const width = split ? RAPI_SPLIT_WIDTH_PX : 0;
    // On the desktop the page is in the main window, under hers.
    if (floating) sendToWindow('main', SPLIT_WIDTH_EVENT, width);
    else applySplitWidth(width);
  }, [split, floating]);
  // Leaving the page (or her window closing) must not leave the room reserved.
  useEffect(
    () => () => {
      if (floating) sendToWindow('main', SPLIT_WIDTH_EVENT, 0);
      else applySplitWidth(0);
    },
    [floating],
  );

  const setSplit = useCallback((next: boolean) => {
    store(next);
    setSplitState(next);
  }, []);
  return [split, setSplit];
}
