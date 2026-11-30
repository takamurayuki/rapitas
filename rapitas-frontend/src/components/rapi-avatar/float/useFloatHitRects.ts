'use client';
/**
 * useFloatHitRects
 *
 * Tells the Rust side where ラピ is drawn in her own window, so clicks land
 * on her there and pass through to the main window everywhere else.
 *
 * Not responsible for the pass-through itself — `rapi_float.rs` tests the
 * cursor against these rectangles.
 */
import { useEffect } from 'react';
import { hitRectsOf, type HitRect } from './rapi-float-protocol';
import { invokeQuietly } from './tauri-bus';
import { subtractRects } from '../split/rapi-cutouts';

/**
 * Everything of hers that takes a click: the avatar, her bubbles (the status
 * line and the panel) and the conversation list, which can drop past the
 * panel's edge on a short window.
 */
export const HIT_SELECTOR =
  '[data-rapi-avatar="true"], [data-speech-bubble="true"], [data-rapi-pane="true"], [role="listbox"]';

/** Floor between two measurements while changes keep coming. */
const MIN_MEASURE_GAP_MS = 100;

/**
 * Attributes whose change can move, show or hide her: she moves by inline
 * style (which resizes nothing) and opens by `display`.
 */
const WATCHED_ATTRIBUTES = [
  'style',
  'class',
  'hidden',
  'role',
  'data-speech-bubble',
  'data-rapi-avatar',
  'data-rapi-pane',
];

/**
 * Start and end of her motions. No `animationiteration`: a looping animation
 * would turn this back into a clock.
 */
const MOTION_EVENTS = [
  'animationstart',
  'animationend',
  'animationcancel',
  'transitionrun',
  'transitionend',
  'transitioncancel',
  'scroll',
];

/** Shadows reach a few pixels past the boxes; a click there should be hers. */
const PAD_PX = 4;

type Send = (rects: HitRect[]) => void;

const NO_CUTOUTS: readonly HitRect[] = [];

/** Module-level so the effect below is not torn down on every render. */
const sendToRust: Send = (rects) => invokeQuietly('set_rapi_float_hit_rects', { rects });

/**
 * Keep the Rust side's copy of her rectangles current. Measured when the DOM,
 * a box size, an animation or the window changes — nothing runs while idle.
 *
 * While a press that started on her is held, the whole window is reported
 * instead: a drag carries the pointer off her faster than she follows, and
 * the moment it left her rectangles the window would stop receiving the
 * moves and drop her mid-air.
 *
 * @param active - False while she is hidden; then nothing is hers / 表示中か
 * @param send - Where the rectangles go; injectable for tests / 送信先
 * @param cutouts - The main window's open menus; clicks there go to them / 通す矩形
 */
export function useFloatHitRects(
  active: boolean,
  send: Send = sendToRust,
  cutouts: readonly HitRect[] = NO_CUTOUTS,
): void {
  const cutoutKey = JSON.stringify(cutouts);
  useEffect(() => {
    const holes = JSON.parse(cutoutKey) as HitRect[];
    let last = '';
    let holding = false;
    let measuredAt = 0;
    let pending: number | null = null;
    let resizeObserver: ResizeObserver | null = null;
    const observed = new Set<Element>();

    // ResizeObserver watches elements, so newly appeared ones are added here.
    const observeSizes = () => {
      if (!resizeObserver) return;
      const current = new Set(document.querySelectorAll(HIT_SELECTOR));
      for (const el of observed) {
        if (current.has(el)) continue;
        resizeObserver.unobserve(el);
        observed.delete(el);
      }
      for (const el of current) {
        if (observed.has(el)) continue;
        resizeObserver.observe(el);
        observed.add(el);
      }
    };

    const report = () => {
      measuredAt = Date.now();
      observeSizes();
      // Hidden by `visibility`, she still has boxes; reporting them would
      // swallow clicks meant for a dialog drawn under her.
      const rects = !active
        ? []
        : holding
          ? [{ x: 0, y: 0, width: window.innerWidth, height: window.innerHeight }]
          : subtractRects(hitRectsOf(document.querySelectorAll(HIT_SELECTOR), PAD_PX), holes);
      const key = JSON.stringify(rects);
      if (key === last) return;
      last = key;
      send(rects);
    };

    if (!active) {
      report();
      return;
    }

    const schedule = () => {
      if (pending !== null) return;
      const delay = Math.max(0, measuredAt + MIN_MEASURE_GAP_MS - Date.now());
      pending = window.setTimeout(() => {
        pending = null;
        report();
      }, delay);
    };

    const onDown = (e: PointerEvent) => {
      if (!(e.target instanceof Element) || !e.target.closest(HIT_SELECTOR)) return;
      holding = true;
      report();
    };
    const onUp = () => {
      if (!holding) return;
      holding = false;
      report();
    };

    if (typeof ResizeObserver !== 'undefined') resizeObserver = new ResizeObserver(schedule);
    const mutations = new MutationObserver(schedule);
    mutations.observe(document.body, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: WATCHED_ATTRIBUTES,
    });

    report();
    for (const type of MOTION_EVENTS) document.addEventListener(type, schedule, true);
    window.addEventListener('resize', schedule);
    document.addEventListener('pointerdown', onDown, true);
    document.addEventListener('pointerup', onUp, true);
    document.addEventListener('pointercancel', onUp, true);
    return () => {
      if (pending !== null) window.clearTimeout(pending);
      mutations.disconnect();
      resizeObserver?.disconnect();
      for (const type of MOTION_EVENTS) document.removeEventListener(type, schedule, true);
      window.removeEventListener('resize', schedule);
      document.removeEventListener('pointerdown', onDown, true);
      document.removeEventListener('pointerup', onUp, true);
      document.removeEventListener('pointercancel', onUp, true);
    };
  }, [active, send, cutoutKey]);
}
