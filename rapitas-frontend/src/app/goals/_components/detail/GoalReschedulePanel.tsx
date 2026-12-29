'use client';
/**
 * GoalReschedulePanel
 *
 * The weekly review's reschedule draft: old and new due dates, and the button
 * that applies them. Hidden when there is no draft.
 */
import { useTranslations } from 'next-intl';
import { useGoalReschedule } from '../../_hooks/useGoalReschedule';

const asDate = (iso: string) => new Date(iso).toLocaleDateString();

const HEAD =
  'border-b border-zinc-200 px-2 py-1.5 text-left text-xs font-medium text-zinc-600 dark:border-zinc-700 dark:text-zinc-400';
const CELL = 'border-b border-zinc-200 px-2 py-1.5 text-[13px] dark:border-zinc-700';

/**
 * Renders the draft of one goal.
 *
 * @param goalId - The goal (project) id / ゴールのID
 */
export function GoalReschedulePanel({ goalId }: { goalId: number }) {
  // NOTE: One state per goal. Without the key, another goal would inherit this
  // one's draft, error, send guard and late confirmation results.
  return <GoalDraft key={goalId} goalId={goalId} />;
}

function GoalDraft({ goalId }: { goalId: number }) {
  const t = useTranslations('goals');
  const { draft, error, submitting, confirm } = useGoalReschedule(goalId);

  const alert = error && (
    <p role="alert" className="mt-2 text-sm text-red-600 dark:text-red-400">
      {error.message ??
        t(error.kind === 'load' ? 'reschedule.loadFailed' : 'reschedule.confirmFailed')}
    </p>
  );
  if (!draft) return alert ? <div className="mb-6">{alert}</div> : null;

  const stats = [
    { label: t('reschedule.overdue'), count: draft.overdueCount },
    { label: t('reschedule.completed'), count: draft.completedCount },
  ];

  return (
    <section
      aria-label={t('reschedule.title')}
      className="mb-6 rounded-lg border border-zinc-300 bg-white p-4 text-zinc-900 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-100"
    >
      <h2 className="mb-3 text-sm font-semibold">
        {t('reschedule.title')}
        <span className="ml-1.5 inline-block rounded border border-amber-600 px-1.5 py-px text-xs font-normal text-amber-800 dark:border-amber-500 dark:text-amber-400">
          {t('reschedule.draft')}
        </span>
      </h2>
      <dl className="mb-3 mt-2 flex gap-6">
        {stats.map((s) => (
          <div
            key={s.label}
            className="flex flex-col-reverse border-l-2 border-zinc-300 pl-2.5 dark:border-zinc-600"
          >
            <dt className="text-xs text-zinc-600 dark:text-zinc-400">{s.label}</dt>
            <dd className="text-xl font-semibold">{t('reschedule.count', { count: s.count })}</dd>
          </div>
        ))}
      </dl>
      <p className="my-2 text-[13px] text-zinc-700 dark:text-zinc-300">{t('reschedule.lead')}</p>
      <table className="my-2 w-full border-collapse">
        <caption className="text-left text-xs text-zinc-600 dark:text-zinc-400">
          {t('reschedule.caption')}
        </caption>
        <thead>
          <tr>
            <th scope="col" className={HEAD}>
              {t('reschedule.colTask')}
            </th>
            <th scope="col" className={HEAD}>
              {t('reschedule.colFrom')}
            </th>
            <th scope="col" className={HEAD}>
              {t('reschedule.colTo')}
            </th>
          </tr>
        </thead>
        <tbody>
          {draft.changes.map((c) => (
            <tr key={c.taskId}>
              <td className={`${CELL} break-all`}>{c.title}</td>
              <td className={CELL}>{asDate(c.from)}</td>
              <td className={CELL}>
                <strong>{asDate(c.to)}</strong>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="my-2 text-[13px] text-zinc-700 dark:text-zinc-300">
        {t(draft.endIsNew ? 'reschedule.endNew' : 'reschedule.endExisting', {
          date: asDate(draft.endDate),
        })}
      </p>
      <p className="text-xs text-zinc-600 dark:text-zinc-400">{t('reschedule.validity')}</p>
      {alert}
      <div className="mt-3 flex justify-end">
        <button
          type="button"
          onClick={() => void confirm()}
          disabled={submitting}
          className="rounded-md border border-indigo-600 bg-indigo-600 px-3.5 py-1.5 text-sm font-medium text-white hover:bg-indigo-700 disabled:opacity-50"
        >
          {t('reschedule.confirm')}
        </button>
      </div>
    </section>
  );
}
