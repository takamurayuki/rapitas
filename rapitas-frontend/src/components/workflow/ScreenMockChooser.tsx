'use client';
/**
 * ScreenMockChooser
 *
 * Shows the screen mocks in script-less sandboxed iframes — one large, switched with
 * tabs; the three side by side only when the caller starts in the list — and lets a person pick one, or say
 * "none of these" with a mandatory reason.
 * Not responsible for fetching the question or posting the answer.
 */

import { useEffect, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import {
  SCREEN_MOCK_COUNT,
  type ScreenMockBlockReason,
  type ScreenMockItem,
} from './screen-mock-payload';
import type { StructuredSelection } from './workflow-question-utils';
import { MOCK_SANDBOX, ScreenMockViewer } from './ScreenMockViewer';

const NONE_KEY = 'none';
const SUBMIT_CLASS =
  'flex items-center gap-2 rounded-lg bg-indigo-600 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-indigo-700 disabled:cursor-not-allowed disabled:opacity-50';
const INPUT_CLASS =
  'w-full rounded-lg border border-zinc-300 bg-white px-3 py-2 text-sm text-zinc-900 focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-500/30 disabled:opacity-50 dark:border-zinc-600 dark:bg-zinc-800 dark:text-zinc-100';
const CARD_BASE = 'flex flex-col gap-2 rounded-lg border bg-white p-3 dark:bg-zinc-900';

interface ScreenMockChooserProps {
  /** `screen-mock-r<round>`, sent back as the selection's questionId. */
  questionId: string;
  mocks: ScreenMockItem[];
  submitting: boolean;
  /** Called with the answer text and the single selection. */
  onSubmit: (answer: string, selections: StructuredSelection[]) => void;
  /** Set by the caller when the payload could not be read; nothing is offered then. */
  blockedReason?: ScreenMockBlockReason;
  /** Start on the three-up list instead of the first mock shown large. */
  startInList?: boolean;
}

function Chooser({ questionId, mocks, submitting, onSubmit, startInList }: ScreenMockChooserProps) {
  const t = useTranslations('workflow.screenMock');
  const [choice, setChoice] = useState<string | null>(null);
  const [reason, setReason] = useState('');
  // NOTE: Opens on one mock shown large. Three side by side squeeze each mock too narrow to
  // judge (user request, 2026-12-16), and the large view offers no way back to that list
  // unless the person opened it from the list (user request, 2026-12-17).
  const [viewing, setViewing] = useState<string | null>(
    startInList ? null : (mocks[0]?.id ?? null),
  );
  // Button that opened the viewer first: focus goes back to it on close.
  const openerId = useRef<string | null>(null);
  const openers = useRef<Record<string, HTMLButtonElement | null>>({});
  const restoreFocus = useRef(false);
  // Blocks any second send (list or viewer) before the parent flips `submitting`. NOTE: only a
  // `submitting` true->false change clears it; opening, closing or switching mocks must not.
  const sent = useRef(false);

  // NOTE: String.prototype.trim also strips U+3000, which backend trim() treats as blank.
  const trimmed = reason.trim();
  const isNone = choice === NONE_KEY;
  const canSubmit = !submitting && choice !== null && (!isNone || trimmed.length > 0);

  const submit = (override?: string) => {
    const picked = override ?? choice;
    if (override === undefined ? !canSubmit : submitting) return;
    if (picked === null || sent.current) return;
    if (picked === NONE_KEY) {
      sent.current = true;
      // The answer is the reason alone: the backend stores the whole answer as the reason.
      onSubmit(trimmed, [{ questionId, selectedKey: NONE_KEY }]);
      return;
    }
    const mock = mocks.find((m) => m.id === picked);
    if (!mock) return;
    sent.current = true;
    onSubmit(t('chosenAnswer', { id: mock.id, summary: mock.summary }), [
      { questionId, selectedKey: mock.id },
    ]);
  };

  // The list is unmounted while viewing, so focus is restored after it renders again.
  useEffect(() => {
    if (viewing !== null || !restoreFocus.current) return;
    restoreFocus.current = false;
    if (openerId.current) openers.current[openerId.current]?.focus();
  }, [viewing]);

  // A failed send flips `submitting` back to false: allow sending again.
  useEffect(() => {
    if (!submitting) sent.current = false;
  }, [submitting]);

  const openViewer = (id: string) => {
    openerId.current = id;
    setViewing(id);
  };
  const closeViewer = () => {
    setViewing(null);
    restoreFocus.current = true;
  };
  // The large view is where a person lands, so "none of these" must be reachable from it too.
  const rejectFromViewer = () => {
    if (sent.current || submitting || trimmed.length === 0) return;
    setChoice(NONE_KEY);
    sent.current = true;
    onSubmit(trimmed, [{ questionId, selectedKey: NONE_KEY }]);
  };
  const selectFromViewer = (id: string) => {
    if (sent.current) return;
    setChoice(id);
    submit(id);
  };

  if (viewing !== null) {
    return (
      <div className="flex flex-col gap-4" data-testid="screen-mock-chooser">
        <ScreenMockViewer
          mocks={mocks}
          currentId={viewing}
          choice={choice}
          submitting={submitting}
          // Opened by itself on arrival: taking focus then would scroll the page to the viewer.
          focusOnMount={openerId.current !== null}
          onNavigate={setViewing}
          onBack={openerId.current !== null ? closeViewer : undefined}
          onSelect={selectFromViewer}
          reason={reason}
          onReasonChange={setReason}
          onReject={rejectFromViewer}
        />
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-4" data-testid="screen-mock-chooser">
      <div className="grid grid-cols-1 gap-3 lg:grid-cols-3">
        {mocks.map((m, i) => {
          const selected = choice === m.id;
          return (
            <div key={m.id} className="flex flex-col gap-2">
              <label
                className={`${CARD_BASE} ${
                  selected
                    ? 'border-indigo-500 ring-2 ring-indigo-500/40'
                    : 'border-zinc-200 dark:border-zinc-700'
                } ${submitting ? 'opacity-60' : 'cursor-pointer'}`}
              >
                <span className="flex items-center gap-2 text-sm font-medium text-zinc-900 dark:text-zinc-100">
                  <input
                    type="radio"
                    name={`screen-mock-${questionId}`}
                    data-testid={`screen-mock-choice-${m.id}`}
                    aria-label={t('mockLabel', { n: i + 1 })}
                    checked={selected}
                    disabled={submitting}
                    onChange={() => setChoice(m.id)}
                    className="h-4 w-4 accent-indigo-600"
                  />
                  {t('mockLabel', { n: i + 1 })}
                </span>
                <iframe
                  title={t('iframeTitle', { n: i + 1 })}
                  sandbox={MOCK_SANDBOX}
                  srcDoc={m.html}
                  className="h-72 w-full rounded border border-zinc-200 bg-white dark:border-zinc-700"
                />
                <span className="text-xs text-zinc-600 dark:text-zinc-400">{m.summary}</span>
              </label>
              {/* NOTE: outside the label so pressing it never toggles the radio. */}
              <button
                type="button"
                data-testid={`screen-mock-open-${m.id}`}
                ref={(el) => {
                  openers.current[m.id] = el;
                }}
                onClick={() => openViewer(m.id)}
                onKeyDown={(e) => {
                  // Enter opens directly; preventDefault stops the native click from opening twice.
                  if (e.key !== 'Enter') return;
                  e.preventDefault();
                  openViewer(m.id);
                }}
                className="self-start rounded-lg border border-zinc-300 bg-white px-3 py-1.5 text-sm text-zinc-900 hover:bg-zinc-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 dark:border-zinc-600 dark:bg-zinc-800 dark:text-zinc-100 dark:hover:bg-zinc-700"
              >
                {t('viewLarge')}
              </button>
            </div>
          );
        })}
      </div>

      <label
        className={`${CARD_BASE} ${
          isNone
            ? 'border-indigo-500 ring-2 ring-indigo-500/40'
            : 'border-zinc-200 dark:border-zinc-700'
        } ${submitting ? 'opacity-60' : 'cursor-pointer'}`}
      >
        <span className="flex items-center gap-2 text-sm font-medium text-zinc-900 dark:text-zinc-100">
          <input
            type="radio"
            name={`screen-mock-${questionId}`}
            data-testid="screen-mock-choice-none"
            aria-label={t('noneOfThese')}
            checked={isNone}
            disabled={submitting}
            onChange={() => setChoice(NONE_KEY)}
            className="h-4 w-4 accent-indigo-600"
          />
          {t('noneOfThese')}
        </span>
      </label>

      {isNone && (
        <div className="flex flex-col gap-1">
          <label
            htmlFor={`screen-mock-reason-${questionId}`}
            className="text-sm text-zinc-700 dark:text-zinc-300"
          >
            {t('reasonLabel')}
          </label>
          <textarea
            id={`screen-mock-reason-${questionId}`}
            data-testid="screen-mock-reason"
            aria-label={t('reasonLabel')}
            rows={3}
            value={reason}
            disabled={submitting}
            placeholder={t('reasonPlaceholder')}
            onChange={(e) => setReason(e.target.value)}
            className={INPUT_CLASS}
          />
          {trimmed.length === 0 && (
            <span className="text-xs text-zinc-500 dark:text-zinc-400">{t('reasonRequired')}</span>
          )}
        </div>
      )}

      <div>
        <button
          type="button"
          data-testid="screen-mock-submit"
          disabled={!canSubmit}
          onClick={() => submit()}
          className={SUBMIT_CLASS}
        >
          {isNone ? t('submitNone') : t('submitMock')}
        </button>
      </div>
    </div>
  );
}

/**
 * Three-mock chooser. Refuses to offer a choice unless exactly three mocks are
 * present and the caller reports no read problem; a new round resets the state.
 *
 * @param props - See {@link ScreenMockChooserProps}.
 */
export function ScreenMockChooser(props: ScreenMockChooserProps) {
  const t = useTranslations('workflow.screenMock');
  const blocked =
    props.blockedReason ?? (props.mocks.length !== SCREEN_MOCK_COUNT ? 'count' : null);
  if (blocked) {
    return (
      <div
        role="alert"
        className="rounded-lg border border-red-300 bg-red-50 p-3 text-sm text-red-800 dark:border-red-800 dark:bg-red-950/40 dark:text-red-200"
      >
        <p className="font-medium">{t('blockedTitle')}</p>
        <p>{t(`blocked.${blocked}`)}</p>
      </div>
    );
  }
  // key: a new round must not inherit the previous round's selection or reason.
  return <Chooser key={props.questionId} {...props} />;
}
