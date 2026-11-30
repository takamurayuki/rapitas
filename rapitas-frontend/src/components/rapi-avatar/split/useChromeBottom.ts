'use client';
/**
 * useChromeBottom
 *
 * Where the app's fixed chrome ends — the desktop caption plus the header —
 * so ラピ's split pane starts under the header instead of covering it.
 *
 * Measured from the header element rather than read from
 * `--app-chrome-bottom`: on the desktop she is drawn in a window of her own
 * whose document has neither the frame attribute nor the header the CSS
 * keys on, so the variable there fell back to 4rem and the pane covered the
 * bottom 33px of the header (2026-11-30). The main window measures and
 * sends it; her window uses what it was sent.
 */
import { useEffect, useState } from 'react';
import { useRapiEnvironment } from '../float/rapi-environment';

/**
 * The bottom of the header (or of the caption when there is no header), in
 * this document's px. Null when neither is drawn.
 *
 * @param doc - The document to measure / 測る文書
 * @returns The bottom edge in px, or null / 下端（px）
 */
export function measureChromeBottom(doc: Document = document): number | null {
  const header = doc.querySelector('.app-main-header');
  if (header) return Math.round(header.getBoundingClientRect().bottom);
  const caption = doc.querySelector('[data-desktop-titlebar]');
  if (caption) return Math.round(caption.getBoundingClientRect().bottom);
  return null;
}

/**
 * Keep the measurement current: on mount, when the window resizes, when the
 * header itself changes size, and whenever `trigger` changes (a navigation
 * can add or remove the header).
 *
 * @param active - False to skip measuring (she reads it from the main window) / 測るか
 * @param trigger - A value whose change means "measure again" / 再計測のきっかけ
 * @returns The bottom edge in px, or null / 下端（px）
 */
export function useMeasuredChromeBottom(active: boolean, trigger?: unknown): number | null {
  const [px, setPx] = useState<number | null>(null);
  useEffect(() => {
    if (!active) return;
    const update = () => setPx(measureChromeBottom());
    update();
    window.addEventListener('resize', update);
    const header = document.querySelector('.app-main-header');
    const observer =
      header && typeof ResizeObserver !== 'undefined' ? new ResizeObserver(update) : null;
    if (header) observer?.observe(header);
    return () => {
      window.removeEventListener('resize', update);
      observer?.disconnect();
    };
  }, [active, trigger]);
  return px;
}

/**
 * Where the split pane should start, in px of the document she is drawn in.
 *
 * @returns The chrome's bottom edge, or null to fall back to the CSS variable / ヘッダーの下端
 */
export function useChromeBottomPx(): number | null {
  const env = useRapiEnvironment();
  const floating = !!env?.floating;
  const own = useMeasuredChromeBottom(!floating);
  return floating ? (env?.chromeBottomPx ?? null) : own;
}

/**
 * The CSS `top` for the pane, given the measured edge.
 *
 * @param px - The measured edge, or null / 計測した下端
 * @returns A CSS length / CSS の長さ
 */
export function splitTop(px: number | null): string {
  return px === null ? 'var(--app-chrome-bottom, 4rem)' : `${px}px`;
}
