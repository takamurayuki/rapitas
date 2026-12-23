'use client';
/**
 * TaskStudyResultSection
 *
 * 結果を残す on a person's task that belongs to a goal: kind, score, mistakes
 * per field and day, each a typed input. Renders nothing for other tasks or a
 * goal without kinds. Not responsible for aggregation.
 */
import { useEffect, useId, useRef, useState } from 'react';
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import type { Task } from '@/types';
import { apiErrorMessage } from '@/app/goals/_hooks/goals-api';
import {
  goalStudyApi,
  isHumanStudyTask,
  isQueued,
  type StudyConfig,
} from '@/app/goals/_hooks/goal-study-api';

/** Today on this device; a UTC date would be yesterday during a Japanese morning. */
function today(): string {
  const now = new Date();
  const two = (n: number) => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${two(now.getMonth() + 1)}-${two(now.getDate())}`;
}

const input =
  'mt-1 block rounded-md border border-zinc-300 bg-white px-2 py-1 text-sm text-zinc-900 disabled:opacity-50 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-100';
const muted = 'text-xs text-zinc-500 dark:text-zinc-400';

/**
 * Renders the result input. The caller keys it by task and goal, so typed values
 * never carry over to another task.
 *
 * @param task - The task shown on the page / 表示中のタスク
 */
export function TaskStudyResultSection({ task }: { task: Task }) {
  const t = useTranslations('goals');
  const id = useId();
  const goalId = isHumanStudyTask(task) ? (task.projectId as number) : null;
  const [config, setConfig] = useState<StudyConfig | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [kindId, setKindId] = useState('');
  const [score, setScore] = useState('');
  const [counts, setCounts] = useState<Record<string, string>>({});
  const [solvedOn, setSolvedOn] = useState(today);
  const [sending, setSending] = useState(false);
  const [outcome, setOutcome] = useState<'saved' | 'queued' | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Synchronous guard: results cannot be deleted, so a double click must not send twice.
  const inFlight = useRef(false);

  useEffect(() => {
    if (goalId === null) return;
    let stale = false;
    goalStudyApi
      .config(goalId)
      .then((loaded) => !stale && setConfig(loaded))
      .catch(
        (err: unknown) =>
          !stale && setLoadError(apiErrorMessage(err) ?? t('study.entry.loadFailed')),
      );
    return () => {
      stale = true;
    };
    // `t` is left out on purpose: it is not stable across renders and would reload forever.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [goalId]);

  useEffect(() => {
    if (outcome !== 'queued') return;
    const resume = () => setOutcome(null);
    window.addEventListener('online', resume);
    return () => window.removeEventListener('online', resume);
  }, [outcome]);

  if (goalId === null) return null;
  if (!loadError && !config?.kinds.length) return null;

  const fields = config?.fields ?? [];
  const queued = outcome === 'queued';
  // The response clears the values, so nothing may be typed while one is on its way.
  const locked = sending || queued;
  const ready = !!kindId && score !== '' && !!solvedOn && !locked;
  const steps = fields.length
    ? (['kind', 'score', 'mistakes', 'solvedOn'] as const)
    : (['kind', 'score', 'solvedOn'] as const);
  const untouched = fields.length > 0 && fields.every((f) => !counts[f.id]);
  const current = !kindId ? 'kind' : score === '' ? 'score' : untouched ? 'mistakes' : 'solvedOn';

  const submit = async () => {
    if (!ready || inFlight.current) return;
    inFlight.current = true;
    setSending(true);
    setOutcome(null);
    setError(null);
    try {
      const response = await goalStudyApi.saveResult(task.id, {
        kindId,
        score: Number(score),
        mistakes: fields.map((f) => ({ fieldId: f.id, count: Number(counts[f.id] ?? '') })),
        solvedOn,
      });
      // Both outcomes clear the values so the same attempt is not entered again.
      setScore('');
      setCounts({});
      setOutcome(isQueued(response) ? 'queued' : 'saved');
    } catch (err) {
      setError(apiErrorMessage(err) ?? t('study.entry.unknownReason'));
    }
    inFlight.current = false;
    setSending(false);
  };

  return (
    <section
      aria-labelledby={`${id}-title`}
      className="mb-6 space-y-2 rounded-xl border border-zinc-200 bg-white p-4 text-sm text-zinc-700 dark:border-zinc-800 dark:bg-indigo-dark-900 dark:text-zinc-200"
    >
      <h2 id={`${id}-title`} className="font-semibold text-zinc-800 dark:text-zinc-100">
        {t('study.entry.title')}
      </h2>
      {loadError ? (
        <p role="alert" className="text-red-600 dark:text-red-400">
          {loadError}
        </p>
      ) : (
        <>
          <ol className="flex flex-wrap gap-1.5 text-xs">
            {steps.map((name, index) => (
              <li
                key={name}
                aria-current={name === current ? 'step' : undefined}
                className={`rounded-full border px-2.5 py-0.5 ${
                  name === current
                    ? 'border-indigo-600 font-semibold text-indigo-600 dark:border-indigo-400 dark:text-indigo-400'
                    : 'border-zinc-300 dark:border-zinc-700'
                }`}
              >
                {index + 1} {t(`study.entry.steps.${name}`)}
              </li>
            ))}
          </ol>
          <div className="flex flex-wrap items-start gap-3">
            <div>
              <label htmlFor={`${id}-kind`}>{t('study.entry.kind')}</label>
              <select
                id={`${id}-kind`}
                aria-label={t('study.entry.kind')}
                value={kindId}
                disabled={locked}
                onChange={(e) => setKindId(e.target.value)}
                className={input}
              >
                <option value="">{t('study.entry.pickKind')}</option>
                {config?.kinds.map((kind) => (
                  <option key={kind.id} value={kind.id}>
                    {kind.name}
                  </option>
                ))}
              </select>
            </div>
            <label>
              {t('study.entry.score')}
              <input
                type="number"
                aria-label={t('study.entry.score')}
                min={0}
                value={score}
                disabled={locked}
                placeholder={t('study.entry.required')}
                onChange={(e) => setScore(e.target.value)}
                className={`${input} w-24`}
              />
            </label>
            <div>
              <label htmlFor={`${id}-day`}>{t('study.entry.solvedOn')}</label>
              <input
                id={`${id}-day`}
                aria-label={t('study.entry.solvedOn')}
                type="date"
                value={solvedOn}
                disabled={locked}
                onChange={(e) => setSolvedOn(e.target.value)}
                className={input}
              />
              <p className={muted}>{t('study.entry.defaultDay')}</p>
            </div>
          </div>
          {fields.length > 0 && (
            <>
              <p className={muted}>{t('study.entry.mistakes')}</p>
              <div className="flex flex-wrap gap-3">
                {fields.map((field) => (
                  <label key={field.id}>
                    {field.name}
                    <input
                      type="number"
                      min={0}
                      aria-label={field.name}
                      placeholder="0"
                      value={counts[field.id] ?? ''}
                      disabled={locked}
                      onChange={(e) => setCounts({ ...counts, [field.id]: e.target.value })}
                      className={`${input} w-20`}
                    />
                  </label>
                ))}
              </div>
            </>
          )}
          <div className="flex justify-end">
            <button
              type="button"
              onClick={() => void submit()}
              disabled={!ready}
              className="rounded-md bg-indigo-600 px-3 py-1.5 font-medium text-white hover:bg-indigo-500 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {sending ? t('study.entry.saving') : t('study.entry.save')}
            </button>
          </div>
          <p className={muted}>{t('study.entry.saveHint')}</p>
          {outcome === 'saved' && (
            <div role="status">
              <p className="font-semibold text-green-600 dark:text-green-400">
                {t('study.entry.saved')}
              </p>
              <p className={muted}>{t('study.entry.savedHint')}</p>
              <div className="flex justify-end">
                <Link
                  href={`/goals/detail?id=${goalId}`}
                  className="rounded-md border border-zinc-300 px-3 py-1.5 hover:bg-zinc-50 dark:border-zinc-700 dark:hover:bg-zinc-800"
                >
                  {t('study.entry.checkGoal')}
                </Link>
              </div>
            </div>
          )}
          {queued && (
            <div role="status">
              <p className="font-semibold text-amber-700 dark:text-amber-400">
                {t('study.queued.title')}
              </p>
              <p className={muted}>{t('study.queued.entry')}</p>
            </div>
          )}
          {error && (
            <p role="alert" className="text-red-600 dark:text-red-400">
              {t('study.entry.failed', { reason: error })}
            </p>
          )}
        </>
      )}
    </section>
  );
}
