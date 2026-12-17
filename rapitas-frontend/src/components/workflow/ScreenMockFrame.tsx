'use client';
/**
 * ScreenMockFrame
 *
 * Renders one screen mock large, in an inert sandboxed iframe inside an outer scroll box, and
 * sizes the iframe to the content height the frame reports. Not responsible for the keys or
 * the choice.
 */

import { useCallback, useEffect, useMemo, useRef, useState, type UIEvent } from 'react';
import { buildMockFrameDoc, MOCK_QUERY_MESSAGE, readMockHeight } from './screen-mock-frame-doc';
import { readFrameAnswer, type AskFrame, type AskResult } from './screen-mock-frame-answer';
import { ScreenMockCommentLayer, type CommentLayerApi } from './ScreenMockCommentLayer';

/**
 * Sandbox of the large frame. NOTE: `allow-scripts` alone — the document keeps an opaque origin,
 * so it cannot read the page, its storage or its cookies. Never add `allow-same-origin`: with
 * scripts on, that hands the mock the whole app (the 2026-12-16 measuring-frame incident).
 * Which script may run, and that nothing may be fetched, is the policy in screen-mock-frame-doc.
 */
export const VIEWER_SANDBOX = 'allow-scripts';

// Used only until the frame reports its height, and for good if it never does (script blocked):
// the iframe starts at one page and gains one each time the reader reaches its bottom edge.
const PAGE_PX = 1200;
const MAX_PAGES = 40;
// Distance from the bottom, in px, that counts as "reached the end" of the loaded part.
const NEAR_BOTTOM_PX = 80;
// A mock sized in viewport units grows each time the frame does. A handful of reports settles an
// ordinary mock (load, fonts); past that the height is kept, so the loop cannot run away.
const MAX_REPORTS = 5;
// How long a query waits for the frame's answer before the place counts as unreadable.
const ASK_TIMEOUT_MS = 500;

interface PendingAsk {
  id: number;
  timer: ReturnType<typeof setTimeout>;
  resolve: (r: AskResult) => void;
}

interface ScreenMockFrameProps {
  title: string;
  html: string;
  /** When given, a transparent layer over the frame takes clicks and draws the comments. */
  commenting?: CommentLayerApi;
}

/**
 * Scroll box with an inert mock frame as tall as its content.
 *
 * @param props.title - Accessible title of the iframe / iframeのタイトル
 * @param props.html - Untrusted mock document / 信頼しないモックのHTML
 * @param props.commenting - Comment state for the layer; omit for a plain view / コメントの状態
 */
export function ScreenMockFrame({ title, html, commenting }: ScreenMockFrameProps) {
  const frameRef = useRef<HTMLIFrameElement>(null);
  const [pages, setPages] = useState(1);
  const [reported, setReported] = useState<{ height: number; count: number } | null>(null);
  const doc = useMemo(() => buildMockFrameDoc(html), [html]);
  const pending = useRef<PendingAsk | null>(null);
  const nextId = useRef(0);

  const settle = useCallback((r: AskResult) => {
    const p = pending.current;
    if (!p) return;
    clearTimeout(p.timer);
    pending.current = null;
    p.resolve(r);
  }, []);

  // One query at a time: a newer one makes the older answer stale, so a late reply to a
  // click that was already replaced cannot move the rectangle.
  const ask = useCallback<AskFrame>(
    (query) =>
      new Promise<AskResult>((resolve) => {
        settle({ status: 'stale' });
        const win = frameRef.current?.contentWindow;
        if (!win) {
          resolve({ status: 'unreadable' });
          return;
        }
        const id = (nextId.current += 1);
        const timer = setTimeout(() => {
          if (pending.current?.id === id) settle({ status: 'unreadable' });
        }, ASK_TIMEOUT_MS);
        pending.current = { id, timer, resolve };
        // '*': a sandboxed frame without allow-same-origin has an opaque origin to target.
        win.postMessage({ type: MOCK_QUERY_MESSAGE, id, ...query }, '*');
      }),
    [settle],
  );

  useEffect(
    () => () => {
      const p = pending.current;
      if (p) clearTimeout(p.timer);
    },
    [],
  );

  useEffect(() => {
    const onMessage = (e: MessageEvent) => {
      // Only this frame's own window is believed: any page or frame can post a message here.
      const own = frameRef.current?.contentWindow;
      if (!own || e.source !== own) return;
      if (pending.current) {
        const target = readFrameAnswer(e, own, pending.current.id);
        if (target) settle({ status: 'ok', target });
      }
      const height = readMockHeight(e.data);
      if (height === null) return;
      setReported((prev) =>
        prev && prev.count >= MAX_REPORTS ? prev : { height, count: (prev?.count ?? 0) + 1 },
      );
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [settle]);

  const onScroll = (e: UIEvent<HTMLDivElement>) => {
    // NOTE: With a known height the frame ends where the mock ends. Growing here regardless is
    // what made the box scroll on into blank pages (user report, 2026-12-16).
    if (reported) return;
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
      <div className="relative">
        <iframe
          ref={frameRef}
          data-testid="screen-mock-viewer-frame"
          title={title}
          tabIndex={-1}
          inert
          sandbox={VIEWER_SANDBOX}
          srcDoc={doc}
          style={{ height: reported ? reported.height : pages * PAGE_PX }}
          className="block w-full bg-white"
        />
        {commenting && (
          <ScreenMockCommentLayer ready={reported !== null} ask={ask} {...commenting} />
        )}
      </div>
    </div>
  );
}
