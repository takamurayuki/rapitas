'use client';
/**
 * useRapiMotion
 *
 * The hooks behind ラピ's motion: whether to move at all, and keeping a
 * looping CSS animation on the avatar's SVG clock.
 */
import { useLayoutEffect, useRef, useSyncExternalStore, type CSSProperties } from 'react';
import { syncDelay } from './rapi-avatar.motion';

function subscribeReducedMotion(cb: () => void) {
  if (typeof window === 'undefined' || !window.matchMedia) return () => {};
  const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
  mq.addEventListener('change', cb);
  return () => mq.removeEventListener('change', cb);
}

function getReducedMotion() {
  return typeof window !== 'undefined' && !!window.matchMedia
    ? window.matchMedia('(prefers-reduced-motion: reduce)').matches
    : false;
}

/**
 * @returns Whether the OS asks for reduced motion / 視差効果を減らす設定か
 */
export function usePrefersReducedMotion(): boolean {
  return useSyncExternalStore(subscribeReducedMotion, getReducedMotion, () => false);
}

/**
 * The time on the avatar's base SVG, which is the clock SMIL ran these loops
 * on: it starts when that SVG is inserted, not when the document did, and the
 * base SVG is never replaced by a poke. Found by walking up the DOM, since the
 * root's ref is not set yet when a layer's layout effect runs.
 */
function avatarClockMs(el: Element): number {
  for (let node = el.parentElement; node; node = node.parentElement) {
    const base = Array.from(node.children).find((c) => c.matches('svg[role="img"]'));
    // NOTE: getCurrentTime is missing in jsdom, hence the optional call.
    if (base) return ((base as SVGSVGElement).getCurrentTime?.() ?? 0) * 1000;
  }
  return 0;
}

/**
 * One looping animation on one layer.
 *
 * The delay is written to the element, not to React's `style`: it must change
 * only when the animation itself does, or every re-render would jump the
 * phase. For the same reason only longhands are used — the `animation`
 * shorthand would reset the delay to zero.
 *
 * Call it from a component inside any keyed subtree, so a replaced element is
 * timed again.
 *
 * @param name - Keyframes to run, or undefined to hold still / キーフレーム名
 * @param durationMs - The loop's period / 周期
 * @returns Props for the layer's element / 層の要素に渡す ref と style
 */
export function useRapiMotion(name: string | undefined, durationMs: number) {
  const ref = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const el = ref.current;
    if (el) el.style.animationDelay = name ? syncDelay(avatarClockMs(el), durationMs) : '';
  }, [name, durationMs]);

  const style: CSSProperties = name
    ? {
        animationName: name,
        animationDuration: `${durationMs}ms`,
        animationTimingFunction: 'linear',
        animationIterationCount: 'infinite',
      }
    : {};

  return { ref, style };
}
