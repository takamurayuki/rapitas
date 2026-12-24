/**
 * ScreenUsageCheck
 *
 * The 14-day question of the task detail: was the screen used, why not, and the proposed
 * redo the person approves or dismisses. Renders nothing when there is no open question.
 * Not responsible for deciding when to ask (backend).
 */
'use client';

import { useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';
import { useScreenUsage, type ScreenUsageChoice } from './useScreenUsage';

const CHOICES: ScreenUsageChoice[] = ['useful', 'inconvenient', 'unused'];
const STEPS = [1, 2, 3, 4] as const;
const PRIMARY =
  'rounded-md border border-indigo-600 bg-indigo-600 px-3.5 py-1.5 text-sm text-white hover:bg-indigo-700 disabled:opacity-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-600';
const PLAIN =
  'rounded-md border border-zinc-500 bg-white px-3.5 py-1.5 text-sm text-zinc-900 hover:bg-zinc-50 disabled:opacity-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-600 dark:border-zinc-500 dark:bg-zinc-800 dark:text-zinc-100 dark:hover:bg-zinc-700';
const MUTED = 'text-xs text-zinc-600 dark:text-zinc-400';

/**
 * The follow-up panel of one task.
 *
 * @param taskId - Task on screen / 表示中のタスク
 * @returns The panel, or null without an open question / 問いが無ければ null
 */
export default function ScreenUsageCheck({ taskId }: { taskId: number }) {
  const t = useTranslations('screenUsage');
  const { view, busy, failed, send } = useScreenUsage(taskId);
  const [picked, setPicked] = useState<ScreenUsageChoice | null>(null);
  const [typed, setTyped] = useState('');

  useEffect(() => {
    setPicked(null);
    setTyped('');
  }, [taskId]);

  if (!view || (view.state !== 'asked' && view.state !== 'proposal')) return null;

  const proposal = view.state === 'proposal';
  const choice = proposal ? (view.answer?.choice ?? null) : picked;
  const reason = proposal ? (view.answer?.reason ?? '') : typed;
  const needsReason = choice === 'inconvenient' || choice === 'unused';
  const step = proposal ? 3 : needsReason ? 2 : 1;

  return (
    <section
      id="td-usage-followup"
      aria-label={t('label')}
      className="mb-6 scroll-mt-16 rounded-lg border border-l-[3px] border-zinc-200 border-l-indigo-600 bg-white p-4 text-zinc-900 dark:border-zinc-700 dark:border-l-indigo-500 dark:bg-zinc-900 dark:text-zinc-100"
    >
      <h2 className="mb-2 text-sm font-semibold tracking-wide text-zinc-600 dark:text-zinc-400">
        {t('heading')}
      </h2>
      <p className="mb-2 text-sm font-semibold">{t('question')}</p>
      <p className={`mb-3 ${MUTED}`}>{t('once')}</p>

      <ol className="mb-3 flex flex-wrap gap-2">
        {STEPS.map((n) => (
          <li
            key={n}
            aria-current={n === step ? 'step' : undefined}
            className={`rounded-md border px-2 py-0.5 text-xs ${
              n === step
                ? 'border-indigo-600 font-semibold text-indigo-600 dark:border-indigo-400 dark:text-indigo-400'
                : 'border-zinc-200 text-zinc-600 dark:border-zinc-700 dark:text-zinc-400'
            }`}
          >
            {t(`step${n}`)}
          </li>
        ))}
      </ol>

      <fieldset disabled={proposal || busy}>
        <legend className={`mb-1 ${MUTED}`}>{t('legend')}</legend>
        {CHOICES.map((c) => (
          <label
            key={c}
            className={`mb-1.5 flex items-center gap-2 rounded-md border px-2.5 py-2 text-sm ${
              c === choice
                ? 'border-indigo-600 bg-indigo-50 dark:border-indigo-400 dark:bg-indigo-950'
                : 'border-zinc-200 dark:border-zinc-700'
            }`}
          >
            <input
              type="radio"
              name={`screen-usage-${taskId}`}
              checked={c === choice}
              onChange={() => setPicked(c)}
            />
            {t(c)}
          </label>
        ))}
      </fieldset>

      {needsReason && (
        <div className="mt-2.5">
          <label htmlFor={`screen-usage-reason-${taskId}`} className="mb-2 block text-sm">
            <strong>{t('reason')}</strong> <span className={MUTED}>{t('reasonHint')}</span>
          </label>
          <textarea
            id={`screen-usage-reason-${taskId}`}
            rows={3}
            maxLength={2000}
            value={reason}
            disabled={proposal || busy}
            placeholder={t('reasonPlaceholder')}
            onChange={(e) => setTyped(e.target.value)}
            className="w-full rounded-md border border-zinc-500 bg-white p-2 text-sm disabled:opacity-60 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-600 dark:border-zinc-500 dark:bg-zinc-800"
          />
        </div>
      )}

      {failed && (
        <p role="alert" className="mt-2 text-sm text-red-700 dark:text-red-400">
          {t('failed')}
        </p>
      )}

      {!proposal && (
        <div className="mt-2 flex flex-wrap justify-end gap-2">
          <button
            type="button"
            className={PRIMARY}
            disabled={!picked || busy}
            onClick={() =>
              void send('answer', { choice: picked, reason: needsReason ? typed : '' })
            }
          >
            {t('send')}
          </button>
        </div>
      )}

      {proposal && (
        <div className="mt-3 rounded-md border border-amber-600 bg-amber-50 p-2.5 text-sm dark:bg-amber-950">
          <p className="mb-2 font-semibold">{t('proposalTitle')}</p>
          <p className="mb-2">{t('proposalBody', { title: view.title })}</p>
          <p className={MUTED}>{t('proposalNote')}</p>
          <div className="mt-2 flex flex-wrap justify-end gap-2">
            <button
              type="button"
              className={PRIMARY}
              disabled={busy}
              onClick={() => void send('approve')}
            >
              {t('approve')}
            </button>
            <button
              type="button"
              className={PLAIN}
              disabled={busy}
              onClick={() => void send('dismiss')}
            >
              {t('dismiss')}
            </button>
          </div>
        </div>
      )}
    </section>
  );
}
