'use client';
/**
 * ScreenMockFrame
 *
 * Renders one screen mock in an inert, script-less iframe inside an outer scroll box that grows the
 * iframe as the reader nears the bottom, so a mock of any length can be read. Not responsible for
 * the keys or the choice.
 */

import { useState, type UIEvent } from 'react';

/** sandbox="" blocks scripts, forms and same-origin access: the mock html is untrusted. */
export const MOCK_SANDBOX = '';

// The content height of a sandboxed (opaque-origin) document cannot be read, so the iframe starts
// at one page and gains one page each time the reader reaches its bottom edge.
const PAGE_PX = 1200;
const MAX_PAGES = 40;
// Distance from the bottom, in px, that counts as "reached the end" of the loaded part.
const NEAR_BOTTOM_PX = 80;

interface ScreenMockFrameProps {
  title: string;
  html: string;
}

/**
 * Scroll box with an inert mock frame that lengthens on demand.
 *
 * @param props.title - Accessible title of the iframe / iframeのタイトル
 * @param props.html - Untrusted mock document / 信頼しないモックのHTML
 */
export function ScreenMockFrame({ title, html }: ScreenMockFrameProps) {
  const [pages, setPages] = useState(1);

  const onScroll = (e: UIEvent<HTMLDivElement>) => {
    const box = e.currentTarget;
    const atEnd = box.scrollTop + box.clientHeight >= box.scrollHeight - NEAR_BOTTOM_PX;
    if (atEnd) setPages((p) => Math.min(p + 1, MAX_PAGES));
  };

  return (
    // NOTE: tabIndex=0 makes the scroll box reachable by keyboard (arrow / page keys scroll it).
    <div
      // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex
      tabIndex={0}
      onScroll={onScroll}
      data-testid="screen-mock-viewer-scroll"
      className="max-h-[32rem] overflow-auto rounded border border-zinc-300 bg-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 dark:border-zinc-600"
    >
      <iframe
        data-testid="screen-mock-viewer-frame"
        title={title}
        tabIndex={-1}
        inert
        sandbox={MOCK_SANDBOX}
        srcDoc={html}
        style={{ height: pages * PAGE_PX }}
        className="block w-full bg-white"
      />
    </div>
  );
}
