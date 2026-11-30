'use client';
/**
 * rapi-cutouts
 *
 * Holes in ラピ's split pane where a menu of the app is open under it (the
 * notifications list, the header's more-menu). On the desktop her pane is a
 * window of its own laid over the app, so no z-index can bring a menu in
 * front of it; instead the pane is cut away where the menu is, and clicks
 * there pass through to the app. The menu stays where it always opens.
 *
 * A menu opts in with `data-rapi-cutout="true"`. The main window measures
 * them and sends the rectangles to her window; in the browser build she is in
 * the same document and measures them herself.
 */
import { useEffect, useLayoutEffect, useState, type RefObject } from 'react';
import { useRapiEnvironment } from '../float/rapi-environment';
import type { HitRect } from '../float/rapi-float-protocol';

/** The attribute a menu sets to be cut out of her pane. */
export const CUTOUT_SELECTOR = '[data-rapi-cutout="true"]';

/**
 * The boxes of the open menus that opted in.
 *
 * @param doc - The document to measure / 測る文書
 * @returns Their rectangles in px / 矩形
 */
export function measureCutouts(doc: Document = document): HitRect[] {
  return Array.from(doc.querySelectorAll(CUTOUT_SELECTOR), (el) => {
    const r = el.getBoundingClientRect();
    return {
      x: Math.round(r.left),
      y: Math.round(r.top),
      width: Math.round(r.width),
      height: Math.round(r.height),
    };
  }).filter((r) => r.width > 0 && r.height > 0);
}

/**
 * Keep the menus' rectangles current while `active`: whenever a menu mounts,
 * unmounts or changes size, and when the window resizes.
 *
 * @param active - False to skip measuring / 測るか
 * @returns The rectangles / 矩形
 */
export function useMeasuredCutouts(active: boolean): HitRect[] {
  const [rects, setRects] = useState<HitRect[]>([]);
  useEffect(() => {
    if (!active) return;
    let key = '';
    const update = () => {
      const next = measureCutouts();
      const k = JSON.stringify(next);
      if (k === key) return;
      key = k;
      setRects(next);
    };
    update();
    const resize = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(update) : null;
    const watch = new MutationObserver(() => {
      resize?.disconnect();
      document.querySelectorAll(CUTOUT_SELECTOR).forEach((el) => resize?.observe(el));
      update();
    });
    watch.observe(document.body, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['data-rapi-cutout'],
    });
    window.addEventListener('resize', update);
    return () => {
      watch.disconnect();
      resize?.disconnect();
      window.removeEventListener('resize', update);
    };
  }, [active]);
  return rects;
}

/**
 * The open menus her pane must leave a hole for: sent from the main window in
 * her own window, measured here in the browser build.
 *
 * @returns The rectangles / 矩形
 */
export function useRapiCutouts(): HitRect[] {
  const env = useRapiEnvironment();
  const floating = !!env?.floating;
  const own = useMeasuredCutouts(!floating);
  return floating ? (env?.cutouts ?? []) : own;
}

/**
 * A `clip-path` that keeps the box `box` except where it meets `holes`.
 * Coordinates of both are in the viewport; the path is in the box's own.
 *
 * @param box - The element's rectangle / 要素の矩形
 * @param holes - What to cut away / くり抜く矩形
 * @returns A CSS clip-path, or '' when nothing meets the box / clip-path の値
 */
export function cutoutClipPath(box: HitRect, holes: readonly HitRect[]): string {
  const inside = holes
    .map((h) => {
      const x1 = Math.max(h.x, box.x) - box.x;
      const y1 = Math.max(h.y, box.y) - box.y;
      const x2 = Math.min(h.x + h.width, box.x + box.width) - box.x;
      const y2 = Math.min(h.y + h.height, box.y + box.height) - box.y;
      return x2 > x1 && y2 > y1 ? `M${x1} ${y1}H${x2}V${y2}H${x1}Z` : '';
    })
    .filter(Boolean);
  if (!inside.length) return '';
  return `path(evenodd, "M0 0H${box.width}V${box.height}H0Z ${inside.join(' ')}")`;
}

/**
 * Cut the open menus out of this element of her pane.
 *
 * @param ref - The pane element / 区画の要素
 * @param holes - From `useRapiCutouts` / くり抜く矩形
 */
export function useCutoutClip(ref: RefObject<HTMLElement | null>, holes: readonly HitRect[]): void {
  const key = JSON.stringify(holes);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    el.style.clipPath = cutoutClipPath(
      { x: r.left, y: r.top, width: r.width, height: r.height },
      JSON.parse(key) as HitRect[],
    );
  }, [ref, key]);
}

/**
 * `rects` with `holes` taken out, each split into at most four pieces, so
 * clicks on a menu under her pane reach it.
 *
 * @param rects - Where she takes clicks / クリックを受ける矩形
 * @param holes - Where she must not / 通す矩形
 * @returns The remaining rectangles / 残りの矩形
 */
export function subtractRects(rects: readonly HitRect[], holes: readonly HitRect[]): HitRect[] {
  let out = [...rects];
  for (const h of holes) {
    const next: HitRect[] = [];
    for (const r of out) {
      const x1 = Math.max(r.x, h.x);
      const y1 = Math.max(r.y, h.y);
      const x2 = Math.min(r.x + r.width, h.x + h.width);
      const y2 = Math.min(r.y + r.height, h.y + h.height);
      if (x2 <= x1 || y2 <= y1) {
        next.push(r);
        continue;
      }
      const piece = (x: number, y: number, w: number, hh: number) => {
        if (w > 0 && hh > 0) next.push({ x, y, width: w, height: hh });
      };
      piece(r.x, r.y, r.width, y1 - r.y); // above
      piece(r.x, y2, r.width, r.y + r.height - y2); // below
      piece(r.x, y1, x1 - r.x, y2 - y1); // left
      piece(x2, y1, r.x + r.width - x2, y2 - y1); // right
    }
    out = next;
  }
  return out;
}
