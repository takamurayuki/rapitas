/**
 * fit-one-line.test
 *
 * The strip hides 「残り N件 · 経過」 only when showing it would push the strip
 * onto a second line.
 */
import { describe, it, expect } from 'vitest';
import { optionalFits } from '../fit-one-line';

describe('optionalFits', () => {
  it.each([
    // available, item widths, gap, optional width, expected
    { available: 600, items: [100, 200], gap: 10, optional: 150, fits: true }, // 100+10+200+10+150 = 470
    { available: 470, items: [100, 200], gap: 10, optional: 150, fits: true }, // exactly full
    { available: 469, items: [100, 200], gap: 10, optional: 150, fits: false },
    { available: 300, items: [100, 250], gap: 10, optional: 50, fits: false }, // items alone overflow
    { available: 200, items: [], gap: 10, optional: 150, fits: true }, // only the optional part
    { available: 0, items: [100], gap: 10, optional: 150, fits: true }, // not laid out yet: keep it
  ])('available=$available items=$items optional=$optional → $fits', (c) => {
    expect(optionalFits(c.available, c.items, c.gap, c.optional)).toBe(c.fits);
  });
});
