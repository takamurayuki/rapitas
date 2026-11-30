'use client';
/**
 * useFlyFrom
 *
 * Moves an element in from where ラピ just was, so switching between floating
 * and the split view looks like her walking over rather than a jump cut —
 * and, on arrival in the pane, a small hop.
 *
 * Uses the Web Animations API on the element itself, so none of her own
 * looping animations (idle, thinking, running) are touched: those live on
 * the drawing inside, this only moves the box around it. Skipped entirely
 * when the user asks for reduced motion.
 */
import { useLayoutEffect, type RefObject } from 'react';

/** How long the walk over takes. */
export const FLY_MS = 520;
/** How long the hop on arrival takes. */
export const HOP_MS = 360;
/** How high she hops — light, not a bounce. */
const HOP_PX = 12;

/** The hop: up, a little settle, down. */
export const HOP_KEYFRAMES: Keyframe[] = [
  { transform: 'translateY(0)' },
  { transform: `translateY(-${HOP_PX}px)`, offset: 0.4 },
  { transform: 'translateY(0)', offset: 0.75 },
  { transform: 'translateY(-2px)', offset: 0.88 },
  { transform: 'translateY(0)' },
];

/** Whether the user asked the system for less motion. */
export function prefersReducedMotion(): boolean {
  try {
    return (
      typeof window !== 'undefined' &&
      !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
    );
  } catch {
    return false;
  }
}

/**
 * The translation that puts an element of rect `to` over rect `from`, centre on centre.
 *
 * @param from - Where she was / 移動前の位置
 * @param to - Where she is now / 移動後の位置
 * @returns The offset in px / 中心どうしのずれ（px）
 */
export function offsetBetween(
  from: Pick<DOMRect, 'left' | 'top' | 'width' | 'height'>,
  to: Pick<DOMRect, 'left' | 'top' | 'width' | 'height'>,
): { dx: number; dy: number } {
  return {
    dx: from.left + from.width / 2 - (to.left + to.width / 2),
    dy: from.top + from.height / 2 - (to.top + to.height / 2),
  };
}

/**
 * Play the walk over (and the hop) once each time `from` changes.
 *
 * @param ref - The element to move / 動かす要素
 * @param from - Where she was just before the switch, or null for no motion / 切り替え直前の位置
 * @param hop - Whether to hop on arrival / 着いたら跳ねるか
 */
export function useFlyFrom(
  ref: RefObject<HTMLElement | null>,
  from: Pick<DOMRect, 'left' | 'top' | 'width' | 'height'> | null,
  hop: boolean,
): void {
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || !from || prefersReducedMotion()) return;
    // jsdom and very old engines have no element.animate; she simply appears.
    if (typeof el.animate !== 'function') return;
    const { dx, dy } = offsetBetween(from, el.getBoundingClientRect());
    const fly = el.animate(
      [{ transform: `translate(${dx}px, ${dy}px)` }, { transform: 'translate(0, 0)' }],
      { duration: FLY_MS, easing: 'cubic-bezier(0.22, 0.9, 0.3, 1)' },
    );
    let hopAnim: Animation | null = null;
    if (hop) {
      fly.finished
        .then(() => {
          hopAnim = el.animate(HOP_KEYFRAMES, { duration: HOP_MS, easing: 'ease-out' });
        })
        // Cancelled (switched back mid-walk): no hop.
        .catch(() => {});
    }
    return () => {
      fly.cancel();
      hopAnim?.cancel();
    };
  }, [ref, from, hop]);
}
