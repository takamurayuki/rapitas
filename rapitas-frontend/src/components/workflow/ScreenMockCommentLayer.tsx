'use client';
/**
 * ScreenMockCommentLayer
 *
 * The transparent layer laid over the inert mock frame. It takes the clicks and drags the
 * frame cannot, asks the frame which elements a point or rectangle means, and draws the
 * rectangles, the eight handles, the numbers and the one open comment box. Everything is
 * drawn here, outside the frame. Not responsible for the frame's document or for storing.
 */

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
} from 'react';
import { useTranslations } from 'next-intl';
import type { AskFrame, CommentTarget, MockComment } from './screen-mock-frame-answer';
import { ScreenMockCommentPopover, POPOVER_SIZE, describeTarget } from './ScreenMockCommentPopover';
import { ScreenMockCommentRect } from './ScreenMockCommentRect';
import {
  clampRect,
  containsPoint,
  placePopover,
  resizeRect,
  type Handle,
  type Rect,
} from './screen-mock-rect-math';

// Time the pointer may spend between a rectangle and its box before the box closes.
const CLOSE_DELAY_MS = 150;

/** Comment state and actions the layer needs. */
export interface CommentLayerApi {
  comments: MockComment[];
  /** The answer already holds the most comments. */
  atCap: boolean;
  onAdd: (text: string, target: CommentTarget) => boolean;
  onUpdate: (index: number, text: string) => boolean;
  onRemove: (index: number) => void;
}

interface Draft {
  id: number;
  rect: Rect;
  target: CommentTarget;
}
interface Drag {
  handle: Handle;
  startX: number;
  startY: number;
  start: Rect;
}

/**
 * Layer that turns clicks into place comments.
 *
 * @param props - The comment API plus `ready` (the frame has reported its height) and `ask`.
 */
export function ScreenMockCommentLayer({
  ready,
  ask,
  comments,
  atCap,
  onAdd,
  onUpdate,
  onRemove,
}: CommentLayerApi & { ready: boolean; ask: AskFrame }) {
  const t = useTranslations('workflow.screenMock');
  const layerRef = useRef<HTMLDivElement>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [drag, setDrag] = useState<Drag | null>(null);
  const [openIdx, setOpenIdx] = useState<number | null>(null);
  const [unreadable, setUnreadable] = useState(false);
  const draftSeq = useRef(0);
  // Bumped whenever the draft is dropped or replaced: an answer that was asked for before
  // that must not bring it back (Esc, Delete or a new click while the frame was answering).
  const guard = useRef(0);
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const local = (e: { clientX: number; clientY: number }) => {
    const b = layerRef.current?.getBoundingClientRect();
    return { x: e.clientX - (b?.left ?? 0), y: e.clientY - (b?.top ?? 0) };
  };
  const cancelClose = useCallback(() => {
    if (closeTimer.current) clearTimeout(closeTimer.current);
    closeTimer.current = null;
  }, []);
  const scheduleClose = useCallback(() => {
    if (closeTimer.current) return;
    closeTimer.current = setTimeout(() => {
      closeTimer.current = null;
      setOpenIdx(null);
    }, CLOSE_DELAY_MS);
  }, []);
  useEffect(() => cancelClose, [cancelClose]);

  // A different mock's comments are a different list: nothing open carries over.
  useEffect(() => {
    if (openIdx !== null && !comments[openIdx]) setOpenIdx(null);
  }, [comments, openIdx]);

  const discard = useCallback(() => {
    guard.current += 1;
    setDrag(null);
    setDraft(null);
  }, []);

  // Esc discards an unsaved rectangle first, then closes an open saved box.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      // Also when no rectangle is up yet: a click may still be waiting for the frame's answer.
      if (draft) discard();
      else {
        guard.current += 1;
        setOpenIdx(null);
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [draft, discard]);

  const applyAnswer = (r: Awaited<ReturnType<AskFrame>>, rect?: Rect, keepId?: number) => {
    if (r.status === 'stale') return;
    if (r.status !== 'ok') {
      setDraft(null);
      setUnreadable(true);
      return;
    }
    setUnreadable(false);
    const { target } = r;
    const box = clampRect(rect ?? target.rect, target.doc);
    draftSeq.current = keepId ?? draftSeq.current + 1;
    setDraft({ id: draftSeq.current, rect: box, target: { ...target, rect: box } });
  };

  const onLayerClick = async (e: ReactMouseEvent) => {
    if (!ready) return;
    const { x, y } = local(e);
    setOpenIdx(null);
    const mine = (guard.current += 1);
    const answer = await ask({ kind: 'point', x, y });
    if (mine === guard.current) applyAnswer(answer);
  };

  const onLayerMove = (e: ReactMouseEvent) => {
    if (draft || drag) return;
    const { x, y } = local(e);
    const hit = comments.findIndex((c) => c.target && containsPoint(c.target.rect, x, y));
    if (hit >= 0) {
      cancelClose();
      setOpenIdx(hit);
    } else if (openIdx !== null) scheduleClose();
  };

  // The drag runs on the window so it keeps going when the pointer leaves the layer.
  useEffect(() => {
    if (!drag || !draft) return;
    const doc = draft.target.doc;
    const rectAt = (e: MouseEvent) =>
      resizeRect(drag.start, drag.handle, e.clientX - drag.startX, e.clientY - drag.startY, doc);
    const move = (e: MouseEvent) => setDraft((d) => (d ? { ...d, rect: rectAt(e) } : d));
    const up = async (e: MouseEvent) => {
      const rect = rectAt(e);
      const id = draft.id;
      const mine = guard.current;
      setDrag(null);
      const answer = await ask({ kind: 'rect', ...rect });
      if (mine === guard.current) applyAnswer(answer, rect, id);
    };
    window.addEventListener('mousemove', move);
    window.addEventListener('mouseup', up);
    return () => {
      window.removeEventListener('mousemove', move);
      window.removeEventListener('mouseup', up);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `applyAnswer` only uses setters and refs.
  }, [drag, ask]);

  const startDrag = (e: ReactMouseEvent, handle: Handle) => {
    if (!draft) return;
    e.preventDefault();
    e.stopPropagation();
    setDrag({ handle, startX: e.clientX, startY: e.clientY, start: draft.rect });
  };

  const popoverStyle = (rect: Rect, doc: { w: number; h: number }) => {
    const p = placePopover(rect, POPOVER_SIZE, doc);
    return {
      left: p.left,
      top: p.top,
      ...(p.side === 'above' ? { transform: 'translateY(-100%)' } : {}),
    };
  };
  const open = !draft && openIdx !== null ? comments[openIdx] : undefined;

  return (
    // NOTE: Pointer-only on purpose — placing a comment by keyboard is out of scope; the
    // arrow keys and tab order of the page are untouched.
    // eslint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-static-element-interactions
    <div
      ref={layerRef}
      data-testid="screen-mock-comment-layer"
      onClick={onLayerClick}
      onMouseMove={onLayerMove}
      className={`absolute inset-0 z-10 ${ready ? 'cursor-crosshair' : 'pointer-events-none'}`}
    >
      {comments.map((c, i) =>
        c.target ? (
          <ScreenMockCommentRect
            key={`${i}-${c.target.rect.x}-${c.target.rect.y}`}
            n={i + 1}
            rect={c.target.rect}
            hot={!draft && openIdx === i}
            label={t('commentNumber', { n: i + 1 })}
            onOpen={() => {
              cancelClose();
              setOpenIdx(i);
            }}
            onLeave={scheduleClose}
          />
        ) : null,
      )}
      {draft && (
        <ScreenMockCommentRect
          n={comments.length + 1}
          rect={draft.rect}
          hot
          draft
          label={t('commentNumber', { n: comments.length + 1 })}
          onHandleDown={startDrag}
        />
      )}
      {draft && (
        <ScreenMockCommentPopover
          key={`draft-${draft.id}`}
          heading={describeTarget(draft.target, t)}
          saved={false}
          initialText=""
          atCap={atCap}
          style={popoverStyle(draft.rect, draft.target.doc)}
          onSave={(text) => {
            if (onAdd(text, draft.target)) discard();
          }}
          onDelete={discard}
          onEnter={cancelClose}
          onLeave={() => {}}
        />
      )}
      {open?.target && openIdx !== null && (
        <ScreenMockCommentPopover
          key={`saved-${openIdx}`}
          heading={describeTarget(open.target, t)}
          saved
          initialText={open.text}
          atCap={atCap}
          style={popoverStyle(open.target.rect, open.target.doc)}
          onSave={(text) => {
            if (onUpdate(openIdx, text)) setOpenIdx(null);
          }}
          onDelete={() => {
            onRemove(openIdx);
            setOpenIdx(null);
          }}
          onEnter={cancelClose}
          onLeave={scheduleClose}
        />
      )}
      {unreadable && (
        <p
          role="status"
          data-testid="screen-mock-comment-unreadable"
          className="absolute left-2 top-2 z-30 rounded border border-red-300 bg-red-50 px-2 py-1 text-xs text-red-800 dark:border-red-800 dark:bg-red-950/60 dark:text-red-200"
        >
          {t('unreadable')}
        </p>
      )}
    </div>
  );
}
