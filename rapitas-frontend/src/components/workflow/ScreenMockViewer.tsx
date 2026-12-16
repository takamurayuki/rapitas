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

import { ScreenMockFrame } from './ScreenMockFrame';

const BTN_CLASS =
  'rounded-lg border border-zinc-300 bg-white px-3 py-1.5 text-sm text-zinc-900 transition-colors hover:bg-zinc-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 disabled:cursor-not-allowed disabled:opacity-50 dark:border-zinc-600 dark:bg-zinc-800 dark:text-zinc-100 dark:hover:bg-zinc-700';
const INPUT_CLASS =
  'w-full rounded-lg border border-zinc-300 bg-white px-3 py-2 text-sm text-zinc-900 focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-500/30 disabled:opacity-50 dark:border-zinc-600 dark:bg-zinc-800 dark:text-zinc-100';
const PRIMARY_CLASS =
  'rounded-lg bg-indigo-600 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-indigo-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50';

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
          {chosenIndex >= 0 ? t('currentChoice', { n: chosenIndex + 1 }) : t('currentChoiceNone')}
        </h3>
      </div>

      <div className="flex flex-col gap-4 lg:flex-row lg:items-start">
        <nav aria-label={t('switcherLabel')} className="flex shrink-0 flex-col gap-2 lg:w-48">
          {mocks.map((m, i) => {
            const current = m.id === mock.id;
            return (
              <button
                key={m.id}
                type="button"
                data-testid={`screen-mock-viewer-tab-${m.id}`}
                aria-current={current ? 'true' : undefined}
                onClick={() => onNavigate(m.id)}
                className={`rounded-lg border p-2 text-left text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 ${
                  current
                    ? 'border-indigo-500 bg-indigo-50 dark:bg-indigo-950/40'
                    : 'border-zinc-200 bg-white hover:bg-zinc-50 dark:border-zinc-700 dark:bg-zinc-900 dark:hover:bg-zinc-800'
                }`}
              >
                <strong className="block text-zinc-900 dark:text-zinc-100">
                  {t('mockLabel', { n: i + 1 })}
                </strong>
                <small className="block text-xs text-zinc-600 dark:text-zinc-400">
                  {m.summary}
                </small>
              </button>
            );
          })}
        </nav>

        <div className="flex min-w-0 flex-1 flex-col gap-3">
          <ScreenMockFrame
            key={mock.id}
            title={t('iframeTitle', { n: index + 1 })}
            html={mock.html}
          />
          <p className="text-sm text-zinc-700 dark:text-zinc-300">{mock.summary}</p>
          {/* NOTE: The key-hint line was removed and the buttons right-aligned (user request, 2026-12-16). The keys themselves still work. */}
          <div className="flex flex-wrap items-center justify-end gap-3 border-t border-zinc-200 pt-3 dark:border-zinc-700">
            <span className="flex flex-wrap items-center justify-end gap-2">
              <button
                type="button"
                data-testid="screen-mock-viewer-prev"
                disabled={!hasPrev}
                onClick={() => go(index - 1)}
                className={BTN_CLASS}
              >
                {t('prevMock')}
              </button>
              <button
                type="button"
                data-testid="screen-mock-viewer-next"
                disabled={!hasNext}
                onClick={() => go(index + 1)}
                className={BTN_CLASS}
              >
                {t('nextMock')}
              </button>
              <button
                type="button"
                data-testid="screen-mock-viewer-select"
                disabled={submitting}
                onClick={() => onSelect(mock.id)}
                onKeyDown={(e) => {
                  // Enter chooses directly; preventDefault stops the native click from sending twice.
                  if (e.key !== 'Enter') return;
                  e.preventDefault();
                  e.stopPropagation();
                  if (!submitting) onSelect(mock.id);
                }}
                className={PRIMARY_CLASS}
              >
                {t('selectThis')}
              </button>
            </span>
          </div>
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
            <div className="flex justify-end">
              <button
                type="button"
                data-testid="screen-mock-viewer-reject"
                disabled={submitting || reason.trim().length === 0}
                onClick={onReject}
                className={BTN_CLASS}
              >
                {t('submitNone')}
              </button>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
