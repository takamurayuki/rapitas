/**
 * task-slide-panel-edge.test
 *
 * Docked right, the task detail panel stops at ラピ's split pane instead of
 * going under it, where its close and split buttons could not be pressed
 * (2026-11-30). With the split view off the variable is 0px, so nothing moves.
 */
import { describe, it, expect } from 'vitest';
import { DOCK_EDGE_CLASS, dockEdgeOffset } from '../task-slide-panel-edge';

describe('the docked edge', () => {
  it('on the right, keeps clear of her pane through its width variable', () => {
    expect(DOCK_EDGE_CLASS.right).toBe('right-[var(--rapi-split-width,0px)]');
    expect(DOCK_EDGE_CLASS.left).toBe('left-0');
  });

  it('adds the same-side split terminal, and on the right her pane too', () => {
    expect(dockEdgeOffset('right', 30)).toEqual({
      right: 'calc(30vw + var(--rapi-split-width, 0px))',
    });
    expect(dockEdgeOffset('left', 30)).toEqual({ left: '30vw' });
  });

  it('leaves the edge to the class when no terminal shares the side', () => {
    expect(dockEdgeOffset('right', 0)).toEqual({});
  });
});
