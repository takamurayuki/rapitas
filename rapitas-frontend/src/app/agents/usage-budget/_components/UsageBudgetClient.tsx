'use client';
/**
 * UsageBudgetClient
 *
 * Composes the usage page: daily × theme usage and classification rules. Data
 * and saving live in useUsageBudget; this component only wires them together.
 */
import { useTranslations } from 'next-intl';
import { AlertCircle, PiggyBank } from 'lucide-react';
import { LoadingSpinner } from '@/components/ui/LoadingSpinner';
import { useUsageBudget } from '../_hooks/useUsageBudget';
import { ThemeDailyUsageTable } from './ThemeDailyUsageTable';
import { ClassificationRulesEditor } from './ClassificationRulesEditor';

/** Usage page body. */
export function UsageBudgetClient() {
  const t = useTranslations('usageBudget');
  const { days, setDays, usage, rules, themes, loading, error, saveRules } = useUsageBudget();

  if (loading) return <LoadingSpinner />;

  return (
    <div className="h-[calc(100vh-5rem)] overflow-auto bg-[var(--background)] scrollbar-thin">
      <div className="mx-auto max-w-7xl space-y-6 px-4 py-8 sm:px-6 lg:px-8">
        <div>
          <h1 className="flex items-center gap-2 text-3xl font-bold text-zinc-900 dark:text-zinc-100">
            <PiggyBank className="h-7 w-7 text-amber-500 dark:text-amber-400" />
            {t('title')}
          </h1>
          <p className="mt-1 text-zinc-500 dark:text-zinc-400">{t('description')}</p>
        </div>

        {error && (
          <div
            role="alert"
            className="flex items-center gap-3 rounded-lg border border-red-200 bg-red-50 p-4 dark:border-red-800 dark:bg-red-900/20"
          >
            <AlertCircle className="h-5 w-5 shrink-0 text-red-600 dark:text-red-400" />
            <p className="text-sm text-red-600 dark:text-red-400">{t('loadFailed')}</p>
          </div>
        )}

        {usage && <ThemeDailyUsageTable usage={usage} days={days} onDaysChange={setDays} />}

        <ClassificationRulesEditor rules={rules} themes={themes} onSave={saveRules} />
      </div>
    </div>
  );
}
