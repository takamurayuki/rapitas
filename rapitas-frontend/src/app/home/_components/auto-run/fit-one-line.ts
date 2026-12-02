/**
 * fit-one-line
 *
 * Decides whether an optional, low-priority part of a one-line strip still fits
 * (the auto-run strip's 「残り N件 · 経過」), and measures the strip to apply it.
 * Does not choose which part is optional; the caller marks it.
 */
import { useLayoutEffect, useState, type RefObject } from 'react';

/**
 * Whether the optional part fits on the same line as the other items.
 *
 * @param available - Content width of the strip in px / 帯の内側の幅
 * @param items - Widths of the always-shown items in px / 常に出す要素の幅
 * @param gap - Column gap between items in px / 要素の間隔
 * @param optional - Width of the optional part in px / 省ける部分の幅
 * @returns True when it fits, or when the strip is not laid out yet / 収まるか
 */
export function optionalFits(
  available: number,
  items: number[],
  gap: number,
  optional: number,
): boolean {
  // Not laid out yet (jsdom, first paint): keep the part instead of flashing it away.
  if (available <= 0) return true;
  const used = items.reduce((sum, w) => sum + w, 0) + gap * items.length;
  return used + optional <= available;
}

/**
 * Show the optional part only while the strip fits on one line.
 *
 * The optional part stays rendered (invisible and out of the flow when hidden),
 * so its width is measurable in both states and hiding it cannot flicker.
 *
 * @param stripRef - The flex strip / 帯
 * @param optionalRef - The optional part / 省ける部分
 * @param mounted - Whether the strip is rendered; re-attaches when it appears / 帯が描かれているか
 * @returns Whether to show the optional part / 省ける部分を出すか
 */
export function useOptionalFits(
  stripRef: RefObject<HTMLElement | null>,
  optionalRef: RefObject<HTMLElement | null>,
  mounted: boolean,
): boolean {
  const [fits, setFits] = useState(true);
  useLayoutEffect(() => {
    const strip = stripRef.current;
    if (!strip || typeof ResizeObserver === 'undefined') return;
    const measure = () => {
      const style = getComputedStyle(strip);
      const available =
        strip.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
      const gap = parseFloat(style.columnGap) || 0;
      const items = Array.from(strip.children)
        .filter((el) => el !== optionalRef.current)
        .map((el) => (el as HTMLElement).getBoundingClientRect().width)
        .filter((w) => w > 0);
      const optional = optionalRef.current?.getBoundingClientRect().width ?? 0;
      setFits(optionalFits(available, items, gap, optional));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(strip);
    return () => observer.disconnect();
  }, [stripRef, optionalRef, mounted]);
  return fits;
}
