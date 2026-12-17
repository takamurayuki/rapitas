/**
 * ScreenMockCommentRect
 *
 * One rectangle on the comment layer: a saved comment's outline with its number, or the
 * unsaved rectangle with its eight resize handles. Not responsible for what the clicks do.
 */

import type { MouseEvent as ReactMouseEvent } from 'react';
import { HANDLES, type Handle, type Rect } from './screen-mock-rect-math';

// Where each handle sits on the rectangle, as percentages of its width and height.
const HANDLE_POS: Record<Handle, { left: string; top: string; cursor: string }> = {
  nw: { left: '0%', top: '0%', cursor: 'nwse-resize' },
  n: { left: '50%', top: '0%', cursor: 'ns-resize' },
  ne: { left: '100%', top: '0%', cursor: 'nesw-resize' },
  e: { left: '100%', top: '50%', cursor: 'ew-resize' },
  se: { left: '100%', top: '100%', cursor: 'nwse-resize' },
  s: { left: '50%', top: '100%', cursor: 'ns-resize' },
  sw: { left: '0%', top: '100%', cursor: 'nesw-resize' },
  w: { left: '0%', top: '50%', cursor: 'ew-resize' },
};

interface RectProps {
  n: number;
  rect: Rect;
  /** Emphasised: the unsaved rectangle, or the one whose box is open. */
  hot: boolean;
  draft?: boolean;
  label: string;
  onOpen?: () => void;
  onLeave?: () => void;
  onHandleDown?: (e: ReactMouseEvent, handle: Handle) => void;
}

/**
 * A comment rectangle with its number.
 *
 * @param props - See {@link RectProps}.
 */
export function ScreenMockCommentRect({
  n,
  rect,
  hot,
  draft,
  label,
  onOpen,
  onLeave,
  onHandleDown,
}: RectProps) {
  return (
    <div
      data-testid={draft ? 'screen-mock-comment-draft' : `screen-mock-comment-rect-${n}`}
      data-hot={hot ? 'true' : undefined}
      style={{ left: rect.x, top: rect.y, width: rect.w, height: rect.h }}
      className={`pointer-events-none absolute ${
        hot
          ? 'border-2 border-indigo-500 bg-indigo-500/10'
          : 'border border-zinc-600 dark:border-zinc-300'
      }`}
    >
      <button
        type="button"
        aria-label={label}
        data-testid={`screen-mock-comment-number-${n}`}
        disabled={draft}
        onMouseEnter={onOpen}
        onMouseLeave={onLeave}
        onMouseMove={(e) => e.stopPropagation()}
        onClick={(e) => {
          e.stopPropagation();
          onOpen?.();
        }}
        className={`pointer-events-auto absolute -left-px -top-5 rounded px-1.5 text-xs text-white ${
          hot ? 'bg-indigo-600' : 'bg-zinc-600 dark:bg-zinc-500'
        }`}
      >
        {n}
      </button>
      {draft &&
        HANDLES.map((h) => (
          // eslint-disable-next-line jsx-a11y/no-static-element-interactions, jsx-a11y/click-events-have-key-events
          <span
            key={h}
            data-testid={`screen-mock-comment-handle-${h}`}
            onMouseDown={(e) => onHandleDown?.(e, h)}
            onClick={(e) => e.stopPropagation()}
            style={{
              left: HANDLE_POS[h].left,
              top: HANDLE_POS[h].top,
              cursor: HANDLE_POS[h].cursor,
            }}
            className="pointer-events-auto absolute h-2.5 w-2.5 -translate-x-1/2 -translate-y-1/2 border border-indigo-600 bg-white dark:bg-zinc-900"
          />
        ))}
    </div>
  );
}
