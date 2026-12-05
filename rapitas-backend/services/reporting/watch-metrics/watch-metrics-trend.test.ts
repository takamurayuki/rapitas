/**
 * watch-metrics-trend.test
 *
 * Window numbering and the "worse for three days in a row" rule (task 1651).
 */
import { describe, expect, it } from 'bun:test';
import { DAY_MS, WINDOW_COUNT, isWorsening, windowIndex } from './watch-metrics-trend';

const NOW = new Date('2026-12-01T00:00:00.000Z');
const ago = (ms: number) => new Date(NOW.getTime() - ms);

describe('windowIndex', () => {
  it('numbers 24h windows back from now, newest first', () => {
    expect(windowIndex(NOW, NOW)).toBe(0);
    expect(windowIndex(ago(DAY_MS - 1), NOW)).toBe(0);
    expect(windowIndex(ago(DAY_MS), NOW)).toBe(1);
    expect(windowIndex(ago(WINDOW_COUNT * DAY_MS - 1), NOW)).toBe(3);
  });

  it('is null outside the four windows', () => {
    expect(windowIndex(ago(WINDOW_COUNT * DAY_MS), NOW)).toBeNull();
    expect(windowIndex(ago(-1), NOW)).toBeNull();
  });
});

describe('isWorsening', () => {
  // series[0] is the newest day; each metric has its own bad direction.
  const cases: Array<[string, 'up' | 'down']> = [
    ['完了の件数', 'down'],
    ['完了1件あたりの差し戻し', 'up'],
    ['人の判断待ちの時間', 'up'],
    ['CI が赤の時間', 'up'],
    ['監督の手作業', 'up'],
    ['差分レビュー不合格の割合', 'up'],
    ['赤くなった回数', 'up'],
  ];

  for (const [name, direction] of cases) {
    it(`marks ${name} after three worse days, not after two`, () => {
      const worse3 = direction === 'up' ? [4, 3, 2, 1] : [1, 2, 3, 4];
      const worse2 = direction === 'up' ? [4, 3, 2, 5] : [1, 2, 3, 0];
      expect(isWorsening(worse3, direction)).toBe(true);
      expect(isWorsening(worse2, direction)).toBe(false);
    });
  }

  it('does not treat an equal day, a missing value or a short series as worse', () => {
    expect(isWorsening([4, 3, 3, 1], 'up')).toBe(false);
    expect(isWorsening([4, 3, null, 1], 'up')).toBe(false);
    expect(isWorsening([4, 3, 2], 'up')).toBe(false);
    expect(isWorsening([1, 2, 3, 4], 'up')).toBe(false);
  });
});
