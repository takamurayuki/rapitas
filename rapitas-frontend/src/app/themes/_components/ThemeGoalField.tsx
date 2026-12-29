/**
 * ThemeGoalField
 *
 * Select for a theme's default goal (task 2226). Fetches the goal list itself
 * each time it is shown; it does not save — the form data is sent by
 * useThemeCrud.
 */
import { useEffect, useId, useState } from 'react';
import { useTranslations } from 'next-intl';
import { goalsApi } from '@/app/goals/_hooks/goals-api';
import type { GoalSummary } from '@/app/goals/_hooks/goals.types';
import { createLogger } from '@/lib/logger';

const logger = createLogger('ThemeGoalField');

type Props = {
  value: number | null;
  onChange: (value: number | null) => void;
};

/**
 * Default-goal select. While the list is unavailable the field is disabled and
 * the current value is left untouched, so saving keeps the theme's goal.
 *
 * @param props.value - Current goal id, or null for none. / 現在のゴールID（なしは null）
 * @param props.onChange - Called with the chosen id, or null for none. / 選んだID、「なし」は null
 */
export function ThemeGoalField({ value, onChange }: Props) {
  const t = useTranslations('themes');
  const id = useId();
  const [goals, setGoals] = useState<GoalSummary[] | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let active = true;
    goalsApi.list().then(
      (list) => {
        if (active) setGoals(list);
      },
      (error: unknown) => {
        logger.error('Failed to fetch goals:', error);
        if (active) setFailed(true);
      },
    );
    return () => {
      active = false;
    };
  }, []);

  const selected = value ?? '';
  // A goal the list does not contain still needs its own row; otherwise the
  // select would read as "None" and choosing None again could not remove it.
  const unlisted = value !== null && !goals?.some((goal) => goal.id === value);
  // The single option shown while the field cannot be used.
  const placeholder = failed
    ? t('defaultGoalFetchFailed')
    : goals === null
      ? t('defaultGoalLoading')
      : goals.length === 0 && value === null
        ? t('defaultGoalEmpty')
        : null;

  return (
    <div>
      <label
        htmlFor={id}
        className="block text-xs font-medium text-zinc-700 dark:text-zinc-300 mb-1"
      >
        {t('defaultGoalLabel')}
      </label>
      <select
        id={id}
        value={selected}
        disabled={placeholder !== null}
        onChange={(e) => onChange(e.target.value ? Number(e.target.value) : null)}
        className="w-full rounded-lg border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-800 px-3 py-2 text-sm focus:outline-none focus:border-indigo-400 transition-all disabled:opacity-60 disabled:cursor-not-allowed"
      >
        {placeholder !== null ? (
          <option value={selected}>{placeholder}</option>
        ) : (
          <>
            <option value="">{t('defaultGoalNone')}</option>
            {goals?.map((goal) => (
              <option key={goal.id} value={goal.id}>
                {goal.name}
              </option>
            ))}
            {unlisted && (
              <option value={selected}>{t('defaultGoalUnlisted', { id: value })}</option>
            )}
          </>
        )}
      </select>
      <p className="mt-1 text-xs text-zinc-500 dark:text-zinc-400">
        {failed ? t('defaultGoalFetchFailedReason') : t('defaultGoalHint')}
      </p>
    </div>
  );
}
