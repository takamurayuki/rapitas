/**
 * screen-mock-rect-math
 *
 * Pure geometry for the comment layer: keeping a rectangle inside the mock and at least
 * 8px wide and tall, resizing it from one of its eight handles, and placing the small
 * comment box next to it. Not responsible for events or drawing.
 */

/** Smallest width or height of a comment rectangle, in px. */
export const MIN_RECT_PX = 8;

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}
export interface Size {
  w: number;
  h: number;
}

/** The eight handles: four corners and four edges. */
export const HANDLES = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'] as const;
export type Handle = (typeof HANDLES)[number];

/**
 * Keep a rectangle inside the document and at least {@link MIN_RECT_PX} on each side.
 *
 * @param r - Rectangle / 長方形
 * @param doc - Document size / 文書の大きさ
 * @returns The adjusted rectangle, in whole px / 収めた長方形
 */
export function clampRect(r: Rect, doc: Size): Rect {
  const w = Math.min(
    Math.max(Math.round(r.w), MIN_RECT_PX),
    Math.max(Math.round(doc.w), MIN_RECT_PX),
  );
  const h = Math.min(
    Math.max(Math.round(r.h), MIN_RECT_PX),
    Math.max(Math.round(doc.h), MIN_RECT_PX),
  );
  const x = Math.min(Math.max(Math.round(r.x), 0), Math.max(Math.round(doc.w) - w, 0));
  const y = Math.min(Math.max(Math.round(r.y), 0), Math.max(Math.round(doc.h) - h, 0));
  return { x, y, w, h };
}

/**
 * Move the edges a handle controls by the drag distance. An edge stops at the document
 * border and {@link MIN_RECT_PX} short of the opposite edge.
 *
 * @param start - Rectangle when the drag began / ドラッグ開始時の長方形
 * @param handle - Grabbed handle / つまみ
 * @param dx - Horizontal drag distance / 横の移動量
 * @param dy - Vertical drag distance / 縦の移動量
 * @param doc - Document size / 文書の大きさ
 * @returns The resized rectangle / 伸び縮み後の長方形
 */
export function resizeRect(start: Rect, handle: Handle, dx: number, dy: number, doc: Size): Rect {
  let left = start.x;
  let top = start.y;
  let right = start.x + start.w;
  let bottom = start.y + start.h;
  if (handle.includes('w')) left = Math.min(Math.max(left + dx, 0), right - MIN_RECT_PX);
  if (handle.includes('e')) right = Math.max(Math.min(right + dx, doc.w), left + MIN_RECT_PX);
  if (handle.includes('n')) top = Math.min(Math.max(top + dy, 0), bottom - MIN_RECT_PX);
  if (handle.includes('s')) bottom = Math.max(Math.min(bottom + dy, doc.h), top + MIN_RECT_PX);
  return clampRect({ x: left, y: top, w: right - left, h: bottom - top }, doc);
}

/**
 * Place the small comment box: below the rectangle, above it when below does not fit,
 * and inside the document horizontally. It never overlaps the rectangle.
 *
 * @param rect - The rectangle the box belongs to / 対象の長方形
 * @param box - Size of the box / 枠の大きさ
 * @param doc - Visible document size / 表示範囲
 * @param gap - Space between rectangle and box / すき間
 * @returns Top-left of the box and which side it took / 位置と置いた側
 */
export function placePopover(
  rect: Rect,
  box: Size,
  doc: Size,
  gap = 6,
): { left: number; top: number; side: 'below' | 'above' } {
  const left = Math.max(0, Math.min(rect.x, doc.w - box.w));
  const below = rect.y + rect.h + gap;
  if (below + box.h <= doc.h) return { left, top: below, side: 'below' };
  const above = rect.y - gap - box.h;
  // Neither side fits: stay below. The box may run past the document's end (the scroll box
  // grows), which is better than covering the rectangle it belongs to.
  if (above < 0) return { left, top: below, side: 'below' };
  // NOTE: For 'above', `top` is the line the box's BOTTOM edge sits on (the caller shifts the
  // box up by its own height), so its real height - which grows with a warning line - can
  // never push it onto the rectangle.
  return { left, top: rect.y - gap, side: 'above' };
}

/**
 * Whether a point is inside a rectangle (edges included).
 *
 * @param r - Rectangle / 長方形
 * @param x - Point x / 点のx
 * @param y - Point y / 点のy
 */
export function containsPoint(r: Rect, x: number, y: number): boolean {
  return x >= r.x && x <= r.x + r.w && y >= r.y && y <= r.y + r.h;
}
