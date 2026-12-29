'use client';
/**
 * GoalStudyPanel
 *
 * The goal page's 結果と合格ライン: the study time, per kind the newest scores, the pass line
 * and the most-missed field, plus the settings form. Shows what the summary API
 * computed; reaching a milestone stays the person's call.
 */
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { goalStudyApi, type StudySummary } from '../../_hooks/goal-study-api';
import { GoalStudySettingsForm } from './GoalStudySettingsForm';

const STEPS = ['setup', 'record', 'check'] as const;

const box =
  'rounded-xl border border-zinc-200 bg-white p-3 dark:border-zinc-800 dark:bg-indigo-dark-900';

/**
 * Renders the results panel.
 *
 * @param goalId - The goal (project) id / ゴールのID
 */
export function GoalStudyPanel({ goalId }: { goalId: number }) {
  const t = useTranslations('goals');
  const titleId = useId();
  const [summary, setSummary] = useState<StudySummary | null>(null);
  const [failed, setFailed] = useState(false);
  // null until the first summary (or the person) decides.
  const [open, setOpen] = useState<boolean | null>(null);
  const latest = useRef(0);

  const load = useCallback(async () => {
    const seq = ++latest.current;
    try {
      const next = await goalStudyApi.summary(goalId);
      if (seq !== latest.current) return;
      setSummary(next);
      setFailed(false);
      setOpen((chosen) => chosen ?? next.kinds.length === 0);
    } catch {
      if (seq === latest.current) setFailed(true);
    }
  }, [goalId]);

  useEffect(() => {
    void load();
  }, [load]);

  // NOTE: A saved config makes the shown summary obsolete (removed kinds, old pass
  // line), so it is dropped before reading again and stays gone if that fails.
  const reload = () => {
    setSummary(null);
    void load();
  };

  const kinds = summary?.kinds ?? null;
  const studyTime = summary?.studyTime;
  // No step is marked while the summary is unknown.
  const step =
    kinds === null ? -1 : !kinds.length ? 0 : kinds.every((k) => k.status === 'none') ? 1 : 2;
  const toggle = () => setOpen((value) => !value);

  return (
    <section
      aria-labelledby={titleId}
      className="mt-6 space-y-2 text-sm text-zinc-700 dark:text-zinc-200"
    >
      <h2 id={titleId} className="text-sm font-semibold text-zinc-800 dark:text-zinc-100">
        {t('study.title')}
      </h2>
      <ol className="flex flex-wrap gap-1.5 text-xs">
        {STEPS.map((name, index) => (
          <li
            key={name}
            aria-current={index === step ? 'step' : undefined}
            className={`rounded-full border px-2.5 py-0.5 ${
              index === step
                ? 'border-indigo-600 font-semibold text-indigo-600 dark:border-indigo-400 dark:text-indigo-400'
                : 'border-zinc-300 dark:border-zinc-700'
            }`}
          >
            {t(`study.steps.${name}`)}
          </li>
        ))}
      </ol>
      {studyTime && (
        <p>
          <strong className="font-semibold text-zinc-900 dark:text-zinc-50">
            {t('study.studyTime', {
              recent: studyTime.last7DaysMinutes,
              total: studyTime.totalMinutes,
            })}
          </strong>
          <span className="block text-xs text-zinc-500 dark:text-zinc-400">
            {t('study.studyTimeNote')}
          </span>
        </p>
      )}
      {failed && (
        <p role="alert" className="text-red-600 dark:text-red-400">
          {t('study.loadFailed')}
        </p>
      )}
      {kinds?.map((kind) => (
        <article key={kind.id} className={box}>
          <h3 className="font-semibold text-zinc-900 dark:text-zinc-50">{kind.name}</h3>
          {kind.status === 'none' ? (
            <>
              <p>{t('study.status.none')}</p>
              <p className="text-xs text-zinc-500 dark:text-zinc-400">{t('study.nextStep')}</p>
            </>
          ) : (
            <>
              <p className="text-xs text-zinc-500 dark:text-zinc-400">
                {t('study.recent', { score: kind.passingScore })}
              </p>
              <p className="tabular-nums">{kind.recent.map((r) => r.score).join(' · ')}</p>
              <p
                className={`font-semibold ${
                  kind.status === 'pass'
                    ? 'text-green-600 dark:text-green-400'
                    : 'text-red-700 dark:text-red-400'
                }`}
              >
                {t(`study.status.${kind.status}`)}
              </p>
              {kind.weakestField && <p>{t('study.weakest', { name: kind.weakestField.name })}</p>}
            </>
          )}
        </article>
      ))}
      <div className="flex justify-end">
        <button
          type="button"
          onClick={toggle}
          aria-expanded={!!open}
          className="rounded-md border border-zinc-300 bg-white px-3 py-1.5 text-sm hover:bg-zinc-50 dark:border-zinc-700 dark:bg-transparent dark:hover:bg-zinc-800"
        >
          {t('study.configure')}
        </button>
      </div>
      <details open={!!open}>
        <summary
          className="cursor-pointer"
          onClick={(e) => {
            // The state is the single owner of `open`; the native toggle would fight it.
            e.preventDefault();
            toggle();
          }}
        >
          {t('study.settings.summary')}
        </summary>
        {open && (
          <div className={`mt-2 ${box}`}>
            <GoalStudySettingsForm goalId={goalId} onSaved={reload} />
          </div>
        )}
      </details>
    </section>
  );
}
