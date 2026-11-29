'use client';

/**
 * phase-timeline/LogJumpButtons
 *
 * Jump-to-top / jump-to-bottom buttons for the phase log, shown at the right
 * end of the phase tab row (2026-11-29) instead of a floating 末尾へ button
 * over the log. Not responsible for scrolling; it calls the pane's controls.
 */

import { useCallback, useRef, useState, type RefObject } from 'react';
import { useTranslations } from 'next-intl';
import { ArrowDownToLine, ArrowUpToLine } from 'lucide-react';

/** Scroll position the pane reports to its parent. */
export interface LogScrollPosition {
  atTop: boolean;
  atBottom: boolean;
}

/** Scroll actions the pane hands to its parent. */
export interface LogScrollControls {
  toTop: () => void;
  toBottom: () => void;
}

/**
 * State the tab row and the pane share: the pane's controls and its position.
 *
 * @returns Controls ref, current position and the position reporter / 操作・位置・位置の通知
 */
export function useLogJumpState() {
  const scrollControls = useRef<LogScrollControls | null>(null);
  // Starts at the top: a freshly opened pane has not been scrolled.
  const [scrollPosition, setScrollPosition] = useState<LogScrollPosition>({
    atTop: true,
    atBottom: false,
  });
  const handleScrollPosition = useCallback((p: LogScrollPosition) => {
    setScrollPosition((prev) =>
      prev.atTop === p.atTop && prev.atBottom === p.atBottom ? prev : p,
    );
  }, []);
  return { scrollControls, scrollPosition, handleScrollPosition };
}

const BUTTON =
  'flex h-6 w-6 items-center justify-center rounded text-zinc-400 transition-colors hover:bg-zinc-800 hover:text-zinc-100 disabled:cursor-default disabled:opacity-30 disabled:hover:bg-transparent';

/**
 * @param controlsRef - The pane's scroll actions, read on click / 操作（押したときに読む）
 * @param position - Where the pane is scrolled to / 今の位置
 */
export function LogJumpButtons({
  controlsRef,
  position,
}: {
  controlsRef: RefObject<LogScrollControls | null>;
  position: LogScrollPosition;
}) {
  const t = useTranslations('phaseTimeline');
  return (
    <div className="flex shrink-0 items-center gap-0.5 px-1" data-testid="log-jump-buttons">
      <button
        type="button"
        className={BUTTON}
        onClick={() => controlsRef.current?.toTop()}
        disabled={position.atTop}
        title={t('scrollToTop')}
        aria-label={t('scrollToTop')}
      >
        <ArrowUpToLine className="h-3.5 w-3.5" />
      </button>
      <button
        type="button"
        className={BUTTON}
        onClick={() => controlsRef.current?.toBottom()}
        disabled={position.atBottom}
        title={t('scrollToBottom')}
        aria-label={t('scrollToBottom')}
      >
        <ArrowDownToLine className="h-3.5 w-3.5" />
      </button>
    </div>
  );
}
