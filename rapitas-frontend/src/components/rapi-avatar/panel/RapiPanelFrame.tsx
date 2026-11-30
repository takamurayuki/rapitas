'use client';
/**
 * RapiPanelFrame
 *
 * Where ラピ's panel is drawn: as her speech bubble next to her while she
 * floats, or as the body of the split pane under her header.
 *
 * One element in both cases, so switching views keeps the panel mounted and
 * with it what was typed and any request in flight. Split out of
 * RapiAvatarPanel (file-size limit).
 */
import type { CSSProperties, ReactNode, RefObject } from 'react';
import { RAPI_BUBBLE_Z } from '@/lib/pane-layering';
import type { PanelPlacement } from '../avatar/drag';
import { BUBBLE_COLORS, SpeechBubble } from '../avatar/SpeechBubble';
import { RAPI_SPLIT_HEADER_PX, RAPI_SPLIT_WIDTH_PX } from '../split/rapi-split-layout';
import { splitTop, useChromeBottomPx } from '../split/useChromeBottom';
import { useCutoutClip, useRapiCutouts } from '../split/rapi-cutouts';

/**
 * How tall the panel is when the window has room.
 *
 * A conversation needs a fixed frame to scroll inside: sized to its
 * content, the panel grew with every line and the box jumped down the
 * screen as she answered.
 */
const PANEL_HEIGHT_PX = 600;

interface RapiPanelFrameProps {
  split: boolean;
  open: boolean;
  placement: PanelPlacement;
  dark: boolean;
  heading: string;
  innerRef: RefObject<HTMLDivElement | null>;
  children: ReactNode;
}

/**
 * @param props - Which view, where she floats, and the panel's contents
 */
const NO_HOLES: never[] = [];

export function RapiPanelFrame({
  split,
  open,
  placement,
  dark,
  heading,
  innerRef,
  children,
}: RapiPanelFrameProps) {
  // Called in both views: hooks may not depend on which one is drawn.
  const chromeBottom = useChromeBottomPx();
  // An open menu of the app under her pane shows through it (rapi-cutouts.ts).
  // Only in the split view: floating, she stays over menus as before (#1541).
  const holes = useRapiCutouts();
  useCutoutClip(innerRef, split ? holes : NO_HOLES);
  if (split) {
    const style: CSSProperties = {
      position: 'fixed',
      top: `calc(${splitTop(chromeBottom)} + ${RAPI_SPLIT_HEADER_PX}px)`,
      right: 0,
      bottom: 0,
      width: RAPI_SPLIT_WIDTH_PX,
      zIndex: RAPI_BUBBLE_Z,
      pointerEvents: 'auto',
    };
    return (
      <div
        ref={innerRef}
        role="region"
        aria-label={heading}
        data-rapi-pane="true"
        className="flex flex-col bg-white dark:bg-zinc-900"
        style={style}
      >
        {children}
      </div>
    );
  }
  return (
    <SpeechBubble
      innerRef={innerRef}
      role="dialog"
      aria-label={heading}
      tailSide={placement.side === 'above' ? 'bottom' : 'top'}
      tailOffsetPx={placement.tailOffsetPx}
      {...BUBBLE_COLORS[dark ? 'dark' : 'light']}
      style={{
        position: 'fixed',
        right: placement.right,
        ...(placement.side === 'above' ? { bottom: placement.bottom } : { top: placement.top }),
        width: placement.width,
        height: Math.min(PANEL_HEIGHT_PX, placement.maxHeightPx),
        zIndex: RAPI_BUBBLE_Z,
        pointerEvents: 'auto',
        // Hidden rather than removed: out of the accessibility tree and out
        // of hit-testing, while the state and any request in flight stay.
        ...(open ? {} : { display: 'none' }),
      }}
      // No radius or border class: the bubble owns both, and its radius is
      // asymmetric where the tail leaves. `shadow-lg` not `shadow-xl` —
      // overlays get one elevation level (docs/design/ui-design-language.md).
      // Width from `placement` (448px, narrowed to the window). It was
      // 320px, which made the box too cramped to write a request in
      // (reported 2026-11-14).
      className="flex flex-col shadow-lg"
    >
      {children}
    </SpeechBubble>
  );
}
