/**
 * rapi-cutouts.test
 *
 * A menu of the app opened under ラピ's split pane (the notifications list)
 * must show and take clicks where it always opens, not be moved: her pane is
 * cut away there instead (asked 2026-11-30).
 */
import { describe, it, expect, afterEach } from 'vitest';
import { cutoutClipPath, measureCutouts, subtractRects } from '../rapi-cutouts';

const pane = { x: 1500, y: 97, width: 420, height: 983 };

describe('cutoutClipPath', () => {
  it('keeps the pane but cuts a hole where the menu meets it, in the pane own coordinates', () => {
    const menu = { x: 1410, y: 105, width: 320, height: 400 };
    expect(cutoutClipPath(pane, [menu])).toBe('path(evenodd, "M0 0H420V983H0Z M0 8H230V408H0Z")');
  });
  it('is empty when no menu meets the pane', () => {
    expect(cutoutClipPath(pane, [])).toBe('');
    expect(cutoutClipPath(pane, [{ x: 900, y: 105, width: 300, height: 300 }])).toBe('');
  });
});

describe('subtractRects', () => {
  it('stops her taking clicks on the menu, and keeps the rest of the pane', () => {
    const menu = { x: 1410, y: 105, width: 320, height: 400 };
    const left = subtractRects([pane], [menu]);
    const covers = (x: number, y: number) =>
      left.some((r) => x >= r.x && x < r.x + r.width && y >= r.y && y < r.y + r.height);
    expect(covers(1600, 300)).toBe(false); // on the menu
    expect(covers(1800, 300)).toBe(true); // beside it
    expect(covers(1600, 700)).toBe(true); // below it
    expect(covers(1600, 100)).toBe(true); // above it
  });
  it('leaves rects the menu does not meet', () => {
    expect(subtractRects([pane], [{ x: 0, y: 0, width: 10, height: 10 }])).toEqual([pane]);
  });
});

describe('measureCutouts', () => {
  afterEach(() => {
    document.body.innerHTML = '';
  });
  it('measures only the menus that opted in', () => {
    document.body.innerHTML = '<div data-rapi-cutout="true"></div><div role="menu"></div>';
    const el = document.querySelector('[data-rapi-cutout]') as HTMLElement;
    el.getBoundingClientRect = () => ({ left: 1410, top: 105, width: 320, height: 400 }) as DOMRect;
    expect(measureCutouts()).toEqual([{ x: 1410, y: 105, width: 320, height: 400 }]);
  });
});
