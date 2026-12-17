/**
 * screen-mock-rect-math.test
 *
 * Pins the border and 8px limits of a comment rectangle and the side the small box takes.
 */
import { describe, expect, it } from 'vitest';
import { clampRect, containsPoint, placePopover, resizeRect } from './screen-mock-rect-math';

const DOC = { w: 400, h: 300 };

describe('clamps the rect to the document edge', () => {
  it('stops an east drag at the right border', () => {
    expect(resizeRect({ x: 100, y: 50, w: 100, h: 50 }, 'e', 999, 0, DOC)).toEqual({
      x: 100,
      y: 50,
      w: 300,
      h: 50,
    });
  });
  it('stops a north-west drag at the top-left corner', () => {
    expect(resizeRect({ x: 10, y: 10, w: 100, h: 50 }, 'nw', -50, -50, DOC)).toEqual({
      x: 0,
      y: 0,
      w: 110,
      h: 60,
    });
  });
  it('pulls a rect that starts outside back in', () => {
    expect(clampRect({ x: 390, y: 290, w: 50, h: 50 }, DOC)).toEqual({
      x: 350,
      y: 250,
      w: 50,
      h: 50,
    });
  });
});

describe('keeps the rect at least 8px', () => {
  it('stops shrinking from the east at 8px wide', () => {
    expect(resizeRect({ x: 100, y: 50, w: 100, h: 50 }, 'e', -500, 0, DOC).w).toBe(8);
  });
  it('stops shrinking from the north at 8px tall', () => {
    const r = resizeRect({ x: 100, y: 50, w: 100, h: 50 }, 'n', 0, 500, DOC);
    expect(r.h).toBe(8);
    expect(r.y).toBe(92);
  });
  it('allows exactly 8px', () => {
    expect(resizeRect({ x: 0, y: 0, w: 20, h: 20 }, 'se', -12, -12, DOC)).toMatchObject({
      w: 8,
      h: 8,
    });
  });
});

describe('placePopover', () => {
  const box = { w: 260, h: 150 };
  it('places the box below the rect by default', () => {
    expect(placePopover({ x: 20, y: 20, w: 100, h: 30 }, box, DOC)).toEqual({
      left: 20,
      top: 56,
      side: 'below',
    });
  });
  it('places the box above when below does not fit', () => {
    const p = placePopover({ x: 20, y: 200, w: 100, h: 60 }, box, DOC);
    expect(p.side).toBe('above');
    expect(p.top).toBe(194); // bottom edge line: rect.y - gap
  });
  it('keeps the box inside the stage horizontally', () => {
    expect(placePopover({ x: 380, y: 20, w: 20, h: 20 }, box, DOC).left).toBe(140);
    expect(placePopover({ x: 0, y: 20, w: 20, h: 20 }, box, DOC).left).toBe(0);
  });
});

describe('containsPoint', () => {
  it('includes the edges and excludes the outside', () => {
    const r = { x: 10, y: 10, w: 10, h: 10 };
    expect(containsPoint(r, 20, 20)).toBe(true);
    expect(containsPoint(r, 21, 20)).toBe(false);
  });
});
