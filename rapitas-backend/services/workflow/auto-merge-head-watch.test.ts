/**
 * auto-merge-head-watch tests
 *
 * A head SHA change is only reported when a different SHA replaces a remembered one.
 */
import { beforeEach, describe, expect, it } from 'bun:test';
import {
  forgetHead,
  HEAD_WATCH_MAX,
  observeHead,
  resetHeadWatchForTests,
} from './auto-merge-head-watch';

beforeEach(resetHeadWatchForTests);

describe('observeHead', () => {
  it('falls back to the commit date when no earlier sha is known', () => {
    expect(observeHead(1, 'A', 100)).toBeNull();
  });

  it('keeps timing out while the head sha is unchanged', () => {
    observeHead(1, 'A', 100);
    expect(observeHead(1, 'A', 200)).toBeNull();
  });

  it('reports the time a different sha replaced the remembered one, and keeps it', () => {
    observeHead(1, 'A', 100);
    expect(observeHead(1, 'B', 200)).toBe(200);
    expect(observeHead(1, 'B', 300)).toBe(200);
    expect(observeHead(1, 'C', 400)).toBe(400);
  });

  it('ignores a missing head sha', () => {
    observeHead(1, 'A', 100);
    expect(observeHead(1, null, 200)).toBeNull();
    expect(observeHead(1, 'B', 300)).toBe(300);
  });

  it('treats a forgotten task as a first sighting', () => {
    observeHead(1, 'A', 100);
    forgetHead(1);
    expect(observeHead(1, 'B', 200)).toBeNull();
  });

  it('keeps tasks apart', () => {
    observeHead(1, 'A', 100);
    expect(observeHead(2, 'B', 200)).toBeNull();
  });

  it('drops the oldest record past the cap', () => {
    for (let i = 0; i < HEAD_WATCH_MAX + 1; i++) observeHead(i, 'A', 1);
    expect(observeHead(0, 'B', 5)).toBeNull(); // forgotten → first sighting
    expect(observeHead(HEAD_WATCH_MAX, 'B', 5)).toBe(5); // still remembered
  });
});
