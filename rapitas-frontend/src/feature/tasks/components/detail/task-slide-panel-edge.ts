/**
 * task-slide-panel-edge
 *
 * Where the task detail panel's docked edge sits when something else already
 * holds that edge: the same-side split terminal, and on the right ラピ's split
 * pane (`--rapi-split-width`, 0px when it is off). The pane is her own window
 * over the app on the desktop, so the panel stops at it instead of going
 * under it, with its close and split buttons out of reach (2026-11-30).
 */
import type { CSSProperties } from 'react';

/**
 * The inline offset of the panel's docked edge, past the same-side split
 * terminal. On the right the class already keeps it clear of ラピ's pane;
 * this adds the terminal on top of that.
 *
 * @param side - Which edge the panel is docked to / ドック側
 * @param terminalVw - The same-side split terminal's width in vw, or 0 / 同じ側のターミナルの幅
 * @returns Style to spread into the panel / パネルに渡すスタイル
 */
export function dockEdgeOffset(side: 'left' | 'right', terminalVw: number): CSSProperties {
  if (!terminalVw) return {};
  return side === 'right'
    ? { right: `calc(${terminalVw}vw + var(--rapi-split-width, 0px))` }
    : { left: `${terminalVw}vw` };
}

/** The panel's class for its docked edge. */
export const DOCK_EDGE_CLASS = {
  right: 'right-[var(--rapi-split-width,0px)]',
  left: 'left-0',
} as const;
