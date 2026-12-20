'use client';
/**
 * ScreenMockViewer
 *
 * Shows one screen mock large, with tabs, previous/next buttons, arrow-key switching, a
 * choose button and a reason field that asks for all mocks to be redone. Not responsible for sending the
 * answer: choosing is reported to the caller, which owns the submit path.
 */

import { useEffect, useRef } from 'react';
import { useTranslations } from 'next-intl';
import type { ScreenMockItem } from './screen-mock-payload';
import type { MockComment } from './screen-mock-frame-answer';
import { MAX_COMMENTS, type ScreenMockCommentsApi } from './use-screen-mock-comments';
import { ScreenMockFrame } from './ScreenMockFrame';
import { ScreenMockPriorComments } from './ScreenMockPriorComments';
import { ScreenMockViewerActions, BTN_CLASS } from './ScreenMockViewerActions';
import { ScreenMockViewerTabs } from './ScreenMockViewerTabs';

const INPUT_CLASS =
  'w-full rounded-lg border border-zinc-300 bg-white px-3 py-2 text-sm text-zinc-900 focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-500/30 disabled:opacity-50 dark:border-zinc-600 dark:bg-zinc-800 dark:text-zinc-100';

interface ScreenMockViewerProps {
  mocks: ScreenMockItem[];
  /** Id of the mock shown large. */
  currentId: string;
  /** Currently chosen id (a mock id or `none`), or null. */
  choice: string | null;
  submitting: boolean;
  onNavigate: (id: string) => void;
  /** Called when the person presses the choose button for the current mock. */
  onSelect: (id: string) => void;
  /** What the person wants changed; shared with the list's "none of these" reason. */
  reason: string;
  onReasonChange: (value: string) => void;
  /** Called when the person sends the reason to have all mocks redone. */
  onReject: () => void;
  /** The comments left so far, kept per mock. */
  comments: ScreenMockCommentsApi;
  /** Set for the one-mock check: earlier comments, and the way back to three mocks. */
  single?: { prior: MockComment[]; onBack: () => void };
}

/**
 * One-mock-at-a-time viewer. It never takes focus by itself: it is what a person lands on,
 * and taking focus would scroll the page to it.
 *
 * @param props - See {@link ScreenMockViewerProps}.
 */
export function ScreenMockViewer({
  mocks,
  currentId,
  choice,
  submitting,
  onNavigate,
  onSelect,
  reason,
  onReasonChange,
  onReject,
  comments,
  single,
}: ScreenMockViewerProps) {
  const t = useTranslations('workflow.screenMock');
  const index = Math.max(
    0,
    mocks.findIndex((m) => m.id === currentId),
  );
  const mock = mocks[index];
  const hasPrev = index > 0;
  const hasNext = index < mocks.length - 1;
  const chosenIndex = mocks.findIndex((m) => m.id === choice);
  const mine = mock ? comments.of(mock.id) : [];
  const reasonEmpty = reason.trim().length === 0;
  // Not shown while submitting: typing cannot enable the button then.
  const showRejectHint = reasonEmpty && !submitting;
  // The primary button says what it will do: choose, or choose and redraw with the comments.
  let primaryLabel = t('selectThis');
  if (single) primaryLabel = t(mine.length > 0 ? 'singleSend' : 'singleProceed');
  else if (mine.length > 0) primaryLabel = t('selectWithComments', { n: mine.length });

  const go = (to: number) => {
    const target = mocks[to];
    if (target) onNavigate(target.id);
  };

  const onKeyDown = (e: globalThis.KeyboardEvent) => {
    // Arrows move the caret while writing the reason; they must not switch the mock there.
    if (e.target instanceof HTMLTextAreaElement) return;
    if (e.key === 'ArrowLeft' && hasPrev) {
      e.preventDefault();
      go(index - 1);
    } else if (e.key === 'ArrowRight' && hasNext) {
      e.preventDefault();
      go(index + 1);
    }
  };
  // Latest handler in a ref so the document listener below is attached once.
  const keyHandler = useRef(onKeyDown);
  keyHandler.current = onKeyDown;

  // NOTE: listens on document, not on the section: after a click on the (inert) mock the focus
  // can rest on <body>, where a section-level handler would never see the arrows.
  useEffect(() => {
    const listener = (e: globalThis.KeyboardEvent) => keyHandler.current(e);
    document.addEventListener('keydown', listener);
    return () => document.removeEventListener('keydown', listener);
  }, []);

  if (!mock) return null;

  return (
    <section
      aria-label={t('viewerLabel')}
      data-testid="screen-mock-viewer"
      className="flex flex-col gap-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-zinc-200 pb-2 dark:border-zinc-700">
        <h3
          data-testid="screen-mock-viewer-heading"
          className="text-sm text-zinc-900 dark:text-zinc-100"
        >
          <strong>{t('position', { n: index + 1, total: mocks.length })}</strong>
          {' · '}
          {single
            ? t('singleHeading')
            : chosenIndex >= 0
              ? t('currentChoice', { n: chosenIndex + 1 })
              : t('currentChoiceNone')}
        </h3>
      </div>

      {!single && (
        <ScreenMockViewerTabs mocks={mocks} currentId={mock.id} onNavigate={onNavigate} />
      )}
      <p className="text-sm text-zinc-700 dark:text-zinc-300">{mock.summary}</p>
      {single && <ScreenMockPriorComments comments={single.prior} />}
      <ScreenMockFrame
        key={mock.id}
        title={t('iframeTitle', { n: index + 1 })}
        html={mock.html}
        commenting={{
          comments: mine,
          atCap: mine.length >= MAX_COMMENTS,
          onAdd: (text, target) => comments.add(mock.id, text, target),
          onUpdate: (i, text) => comments.update(mock.id, i, text),
          onRemove: (i) => comments.remove(mock.id, i),
        }}
      />
      <ScreenMockViewerActions
        hasPrev={hasPrev}
        hasNext={hasNext}
        submitting={submitting}
        primaryLabel={primaryLabel}
        onPrev={() => go(index - 1)}
        onNext={() => go(index + 1)}
        onPrimary={() => onSelect(mock.id)}
        onBack={single?.onBack}
      />
      {/* NOTE: Hidden once any mock has a comment (user decision, 2026-12-17): a comment means
          "redraw this one", and the three-mock redo would compete with it. */}
      {comments.total === 0 && !single && (
        <div className="flex flex-col gap-1 border-t border-zinc-200 pt-3 dark:border-zinc-700">
          <label
            htmlFor="screen-mock-viewer-reason"
            className="text-sm text-zinc-700 dark:text-zinc-300"
          >
            {t('reasonLabel')}
          </label>
          <textarea
            id="screen-mock-viewer-reason"
            data-testid="screen-mock-viewer-reason"
            aria-label={t('reasonLabel')}
            rows={3}
            value={reason}
            disabled={submitting}
            placeholder={t('reasonPlaceholder')}
            onChange={(e) => onReasonChange(e.target.value)}
            className={INPUT_CLASS}
          />
          <div className="flex flex-wrap items-center justify-end gap-x-3 gap-y-2">
            {showRejectHint && (
              <p
                id="screen-mock-viewer-reason-hint"
                data-testid="screen-mock-viewer-reason-hint"
                className="text-sm text-zinc-600 dark:text-zinc-400"
              >
                {t('rejectHint')}
              </p>
            )}
            <button
              type="button"
              data-testid="screen-mock-viewer-reject"
              disabled={submitting || reasonEmpty}
              aria-describedby={showRejectHint ? 'screen-mock-viewer-reason-hint' : undefined}
              onClick={onReject}
              className={BTN_CLASS}
            >
              {t('submitNone')}
            </button>
          </div>
        </div>
      )}
    </section>
  );
}
