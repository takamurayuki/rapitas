'use client';

/**
 * BorderSpinner
 *
 * The dash that travels around a running status icon, drawn as pre-positioned
 * frames on a strip that only `transform` moves. Not responsible for deciding
 * when a task is running.
 */

import { memo } from 'react';

/** Frames per loop: 90 over 1.5 s keeps the motion at 60 fps. */
export const BORDER_SPINNER_FRAMES = 90;

/**
 * Distance between frames in px, mirrored by the `icon-outer-border-spin`
 * keyframes in globals.css. In px because a percentage translate is not
 * guaranteed to run on the compositor.
 */
export const BORDER_SPINNER_PITCH_PX = 32;

// `period` is dash + gap and equals the rect's perimeter, so one loop joins up.
const SHAPES = {
  32: { side: 30, rx: 7, dash: 20, gap: 87.96 },
  24: { side: 22, rx: 5, dash: 14, gap: 65.42 },
  20: { side: 18, rx: 4, dash: 12, gap: 53.13 },
} as const;

/** viewBox size of a supported border shape. */
export type BorderSpinnerShape = keyof typeof SHAPES;

interface BorderSpinnerProps {
  /** viewBox size, which fixes the corner radius and dash length. */
  shape: BorderSpinnerShape;
  /** Stroke colour. */
  color: string;
}

/**
 * Animated border overlaying its `relative` parent, 2px larger on each side.
 *
 * NOTE: The rendered size must not exceed BORDER_SPINNER_PITCH_PX, or the
 * neighbouring frame shows inside the window.
 *
 * @param props - Border shape and colour. / 枠の形状と色
 */
function BorderSpinner({ shape, color }: BorderSpinnerProps) {
  const { side, rx, dash, gap } = SHAPES[shape];

  return (
    // NOTE: Sized from the parent rather than in px — border widths round to
    // fractional pixels at DPR 1.5 and the window has to follow them.
    <div
      data-border-spinner
      aria-hidden="true"
      className="pointer-events-none absolute -inset-0.5 h-[calc(100%+4px)] w-[calc(100%+4px)] overflow-hidden"
    >
      <div
        className="absolute inset-0"
        style={{
          animation: `icon-outer-border-spin 1.5s steps(${BORDER_SPINNER_FRAMES}) infinite`,
        }}
      >
        {Array.from({ length: BORDER_SPINNER_FRAMES }, (_, frame) => (
          <svg
            key={frame}
            className="absolute top-0 h-full w-full"
            style={{ left: frame * BORDER_SPINNER_PITCH_PX }}
            viewBox={`0 0 ${shape} ${shape}`}
            fill="none"
          >
            <rect
              x="1"
              y="1"
              width={side}
              height={side}
              rx={rx}
              stroke={color}
              strokeWidth="2"
              strokeDasharray={`${dash} ${gap}`}
              strokeDashoffset={-((dash + gap) * frame) / BORDER_SPINNER_FRAMES}
              strokeLinecap="round"
            />
          </svg>
        ))}
      </div>
    </div>
  );
}

// NOTE: memo — hosts re-render every second for the elapsed timer; 90 frames need not.
export default memo(BorderSpinner);
