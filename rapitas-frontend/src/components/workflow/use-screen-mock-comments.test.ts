/**
 * use-screen-mock-comments.test
 *
 * Pins the comment rules: the 20 and 1000 caps at their exact edge, renumbering on delete,
 * and that comments stay with the mock they were left on.
 */
import { act, renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { CommentTarget } from './screen-mock-frame-answer';
import { MAX_COMMENTS, MAX_COMMENT_CHARS, useScreenMockComments } from './use-screen-mock-comments';

const target: CommentTarget = {
  rect: { x: 1, y: 2, w: 30, h: 40 },
  doc: { w: 800, h: 600 },
  partial: false,
  more: 0,
  elements: [{ path: [0], tag: 'div', text: 't', outer: '<div>t</div>' }],
};

describe('blocks save at the 20 comment cap', () => {
  it('saves the 20th and refuses the 21st', () => {
    const { result } = renderHook(() => useScreenMockComments());
    for (let i = 0; i < MAX_COMMENTS; i += 1) {
      act(() => {
        expect(result.current.add('mock-1', `c${i}`, target)).toBe(true);
      });
    }
    act(() => {
      expect(result.current.add('mock-1', 'one more', target)).toBe(false);
    });
    expect(result.current.of('mock-1')).toHaveLength(MAX_COMMENTS);
  });
});

describe('limits a comment to 1000 characters', () => {
  it('saves exactly 1000 and refuses 1001 and blank', () => {
    const { result } = renderHook(() => useScreenMockComments());
    act(() => {
      expect(result.current.add('mock-1', 'a'.repeat(MAX_COMMENT_CHARS), target)).toBe(true);
    });
    act(() => {
      expect(result.current.add('mock-1', 'a'.repeat(MAX_COMMENT_CHARS + 1), target)).toBe(false);
      expect(result.current.add('mock-1', '  \u3000 ', target)).toBe(false);
    });
    expect(result.current.of('mock-1')).toHaveLength(1);
  });
});

describe('renumbers after delete', () => {
  it('removes one and moves the rest up; update changes only the text', () => {
    const { result } = renderHook(() => useScreenMockComments());
    act(() => {
      result.current.add('mock-1', 'a', target);
    });
    act(() => {
      result.current.add('mock-1', 'b', target);
    });
    act(() => {
      result.current.add('mock-1', 'c', target);
    });
    act(() => {
      result.current.update('mock-1', 1, 'B2');
    });
    expect(result.current.of('mock-1').map((c) => c.text)).toEqual(['a', 'B2', 'c']);
    expect(result.current.of('mock-1')[1].target).toEqual(target);
    act(() => result.current.remove('mock-1', 0));
    expect(result.current.of('mock-1').map((c) => c.text)).toEqual(['B2', 'c']);
  });
});

describe('keeps comments per mock when switching', () => {
  it('keeps each mock its own list and counts them together', () => {
    const { result } = renderHook(() => useScreenMockComments());
    act(() => {
      result.current.add('mock-1', 'a', target);
    });
    act(() => {
      result.current.add('mock-2', 'b', target);
    });
    expect(result.current.of('mock-1')).toHaveLength(1);
    expect(result.current.of('mock-2')).toHaveLength(1);
    expect(result.current.of('mock-3')).toEqual([]);
    expect(result.current.total).toBe(2);
  });
});
