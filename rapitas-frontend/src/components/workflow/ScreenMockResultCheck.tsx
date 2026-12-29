'use client';
/**
 * ScreenMockResultCheck
 *
 * Result check (#1978): shows the image of the finished screen or the chosen mock, one at a time
 * at full width (#2248), and sends 「このとおりでよい」 or 「直してほしい」+reason straight away, with
 * no confirm dialog. Without a chosen mock (#2056) there are no tabs, only the image. A view with
 * `diffUrl` shows the code diff in place of the image (#2311).
 * Not responsible for reading the question (screen-mock-result-payload) or for posting the answer.
 * NOTE: The image is a plain <img> OUTSIDE the mock frame; the frame itself is never changed.
 */

import { useEffect, useId, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { API_BASE_URL } from '@/utils/api';
import { ScreenMockFrame } from './ScreenMockFrame';
import {
  ScreenMockResultDiff,
  useScreenResultDiff,
  type ResultDiffState,
} from './ScreenMockResultDiff';
import { ScreenMockResultTabs, type ResultTab } from './ScreenMockResultTabs';
import type { ScreenResultBlockReason, ScreenResultView } from './screen-mock-result-payload';
import type { StructuredSelection } from './workflow-question-utils';

// NOTE: Must equal RESULT_KEYS in rapitas-backend screen-mock-result-question.ts.
const OK_KEY = 'ok';
const FIX_KEY = 'fix';

type ImageStatus = 'loading' | 'ok' | 'error';

interface ScreenMockResultCheckProps {
  /** The decoded view, or null when the block could not be read (see blockedReason). */
  view: ScreenResultView | null;
  blockedReason?: ScreenResultBlockReason;
  /** Whether the answer is being posted. */
  submitting: boolean;
  /** Why the last send failed; shown while the typed reason is kept. */
  error?: string | null;
  /** Sends the answer text and the single selection. */
  onSubmit: (answer: string, selections: StructuredSelection[]) => void;
}

const BTN =
  'rounded-lg border-2 px-4 py-3 text-left text-sm transition-all disabled:cursor-not-allowed disabled:opacity-50';
const ALERT =
  'rounded-lg border border-red-300 bg-red-50 px-3 py-2 text-xs text-red-800 dark:border-red-800 dark:bg-red-950/40 dark:text-red-200';
const TAB = 'rounded-md border px-2 py-0.5 text-xs';

function Check({
  view,
  submitting,
  error,
  onSubmit,
}: Omit<ScreenMockResultCheckProps, 'view'> & { view: ScreenResultView }) {
  const t = useTranslations('screenMockResult');
  const [reason, setReason] = useState('');
  const [fixing, setFixing] = useState(false);
  const [dark, setDark] = useState(false);
  const [tab, setTab] = useState<ResultTab>('result');
  const baseId = useId();
  const [status, setStatus] = useState<Record<string, ImageStatus>>({});
  const reasonRef = useRef<HTMLTextAreaElement>(null);
  // Blocks a second send before the parent flips `submitting`; a failed send clears it again.
  const sent = useRef(false);
  useEffect(() => {
    if (!submitting) sent.current = false;
  }, [submitting]);

  // NOTE: String.prototype.trim also strips U+3000, which the backend trim() treats as blank.
  const trimmed = reason.trim();
  const { imageUrl, diffUrl } = view;
  const diff = useScreenResultDiff(diffUrl);
  // NOTE: Seen means THIS load succeeded and was on screen (it can finish behind the mock tab).
  // Remembering the result, not the url, keeps an earlier load from approving a reload.
  const [shownDiff, setShownDiff] = useState<ResultDiffState>();
  if (diff.status === 'ok' && tab === 'result' && shownDiff !== diff) setShownDiff(diff);
  const diffUnseen = !!diffUrl && (diff.status !== 'ok' || shownDiff !== diff);
  const lightStatus = imageUrl === null ? null : (status[imageUrl] ?? 'loading');
  // Not "ok" while the image is loading or, with a mock, when it failed: a person must not
  // approve what they never saw.
  // NOTE: Without a mock the person checks the real screen, so a failed image counts as no image.
  const noImageNeeded = lightStatus === null || (view.html === null && lightStatus === 'error');
  const seen = diffUrl ? !diffUnseen : noImageNeeded || lightStatus === 'ok';
  const canOk = seen && !submitting;
  const canFix = trimmed.length > 0 && !submitting;

  const send = (answer: string, key: string) => {
    if (sent.current || submitting) return;
    sent.current = true;
    onSubmit(answer, [{ questionId: view.questionId, selectedKey: key }]);
  };
  const setImg = (url: string, s: ImageStatus) => setStatus((p) => ({ ...p, [url]: s }));
  const src = (url: string) => `${API_BASE_URL}${url}`;
  const activeUrl = dark && view.darkImageUrl ? view.darkImageUrl : imageUrl;
  const activeStatus = activeUrl === null ? 'error' : (status[activeUrl] ?? 'loading');

  const resultArticle = diffUrl ? (
    <ScreenMockResultDiff state={diff} />
  ) : (
    <article className="rounded-lg border border-zinc-200 p-2 dark:border-zinc-700">
      <h3 className="mb-1.5 text-xs font-semibold text-zinc-600 dark:text-zinc-300">
        {t('imageTitle')}
      </h3>
      {view.darkImageUrl && (
        <div className="mb-1.5 flex gap-1" role="group" aria-label={t('imageTitle')}>
          {[false, true].map((isDark) => (
            <button
              key={String(isDark)}
              type="button"
              aria-pressed={dark === isDark}
              onClick={() => setDark(isDark)}
              className={`${TAB} ${
                dark === isDark
                  ? 'border-indigo-300 bg-indigo-50 text-indigo-700 dark:border-indigo-700 dark:bg-indigo-900/40 dark:text-indigo-200'
                  : 'border-zinc-300 bg-white text-zinc-700 dark:border-zinc-600 dark:bg-zinc-800 dark:text-zinc-200'
              }`}
            >
              {t(isDark ? 'dark' : 'light')}
            </button>
          ))}
        </div>
      )}
      {/* A tall screenshot keeps the full width and scrolls inside this box. */}
      <div
        // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex
        tabIndex={0}
        hidden={activeStatus === 'error'}
        data-testid="screen-result-image-scroll"
        className="max-h-[70vh] overflow-y-auto rounded border border-zinc-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 dark:border-zinc-700"
      >
        {/* The light image stays mounted while the dark tab is open so its load state is kept. */}
        {imageUrl !== null && (
          // eslint-disable-next-line @next/next/no-img-element -- backend-served screenshot, not a static asset
          <img
            src={src(imageUrl)}
            alt={t('imageAlt')}
            hidden={activeUrl !== imageUrl || lightStatus === 'error'}
            onLoad={() => setImg(imageUrl, 'ok')}
            onError={() => setImg(imageUrl, 'error')}
            className="block h-auto w-full"
          />
        )}
        {dark && view.darkImageUrl && status[view.darkImageUrl] !== 'error' && (
          // eslint-disable-next-line @next/next/no-img-element -- backend-served screenshot
          <img
            src={src(view.darkImageUrl)}
            alt={t('imageAltDark')}
            onLoad={() => setImg(view.darkImageUrl as string, 'ok')}
            onError={() => setImg(view.darkImageUrl as string, 'error')}
            className="block h-auto w-full"
          />
        )}
      </div>
      {activeStatus === 'error' && (
        <p role="alert" className={ALERT}>
          {t('imageMissing')}
        </p>
      )}
    </article>
  );
  const ids = {
    result: { tab: `${baseId}-result-tab`, panel: `${baseId}-result-panel` },
    mock: { tab: `${baseId}-mock-tab`, panel: `${baseId}-mock-panel` },
  };

  return (
    <div className="flex flex-col gap-3" data-testid="screen-mock-result-check">
      <section className="flex flex-col gap-2">
        {view.html === null ? (
          resultArticle
        ) : (
          <>
            <ScreenMockResultTabs tab={tab} onSelect={setTab} ids={ids} />
            {/* Hidden, not removed: the image must keep loading while the mock is shown. */}
            <div
              role="tabpanel"
              id={ids.result.panel}
              aria-labelledby={ids.result.tab}
              hidden={tab !== 'result'}
            >
              {resultArticle}
            </div>
            <div
              role="tabpanel"
              id={ids.mock.panel}
              aria-labelledby={ids.mock.tab}
              hidden={tab !== 'mock'}
            >
              {/* Rendered only when shown: a hidden iframe may report a wrong height. */}
              {tab === 'mock' && (
                <article className="rounded-lg border border-zinc-200 p-2 dark:border-zinc-700">
                  <h3 className="mb-1.5 text-xs font-semibold text-zinc-600 dark:text-zinc-300">
                    {t('mockTitle')}
                  </h3>
                  <ScreenMockFrame title={t('mockTitle')} html={view.html} />
                </article>
              )}
            </div>
          </>
        )}
      </section>

      <div className="flex flex-col gap-2">
        <button
          type="button"
          disabled={!canOk}
          onClick={() => send(t('ok'), OK_KEY)}
          className={`${BTN} border-zinc-200 bg-white text-zinc-800 hover:border-indigo-300 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-100`}
        >
          {t(diffUnseen && diff.status !== 'loading' ? 'okNeedsDiff' : 'ok')}
        </button>
        <button
          type="button"
          aria-pressed={fixing}
          disabled={submitting}
          onClick={() => {
            setFixing(true);
            reasonRef.current?.focus();
          }}
          className={`${BTN} ${
            fixing
              ? 'border-indigo-500 bg-indigo-50 text-indigo-900 dark:bg-indigo-900/40 dark:text-indigo-100'
              : 'border-zinc-200 bg-white text-zinc-800 hover:border-indigo-300 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-100'
          }`}
        >
          {t('fix')}
        </button>
      </div>

      <div className="flex flex-col gap-1">
        <label
          htmlFor="screen-result-reason"
          className="text-xs font-semibold text-zinc-600 dark:text-zinc-300"
        >
          {t('reasonLabel')}
        </label>
        <textarea
          id="screen-result-reason"
          ref={reasonRef}
          rows={3}
          value={reason}
          onChange={(e) => setReason(e.target.value)}
          placeholder={t('reasonPlaceholder')}
          className="w-full rounded-lg border border-zinc-300 bg-white p-2 text-sm text-zinc-900 focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-500/30 dark:border-zinc-600 dark:bg-zinc-800 dark:text-zinc-100"
        />
      </div>
      <button
        type="button"
        disabled={!canFix}
        // The answer is the reason alone: the backend stores the whole answer as the reason.
        onClick={() => send(trimmed, FIX_KEY)}
        className="self-end rounded-lg bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-700 disabled:cursor-not-allowed disabled:opacity-50"
      >
        {t('send')}
      </button>
      <p className="text-xs text-zinc-500 dark:text-zinc-400">{t('note')}</p>
      {error && (
        <p role="alert" className={ALERT}>
          {t('sendFailed', { reason: error })}
        </p>
      )}
    </div>
  );
}

/**
 * Result check, or the reason it cannot be shown. A new round remounts it so an earlier round's
 * reason and image state are never carried over.
 *
 * @param props - See {@link ScreenMockResultCheckProps}.
 */
export function ScreenMockResultCheck({
  view,
  blockedReason,
  ...rest
}: ScreenMockResultCheckProps) {
  const t = useTranslations('screenMockResult');
  if (!view) {
    return (
      <div role="alert" className={ALERT}>
        <p className="font-medium">{t('blockedTitle')}</p>
        <p>{t(`blocked.${blockedReason ?? 'invalid_json'}`)}</p>
      </div>
    );
  }
  return <Check key={view.questionId} view={view} {...rest} />;
}
