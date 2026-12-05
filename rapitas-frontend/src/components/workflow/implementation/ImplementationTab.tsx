'use client';
// ImplementationTab

import { useTranslations } from 'next-intl';
import { Spinner } from '@/components/ui/spinner';
import { FilesSection, PlanSection, CommitsSection } from './ImplementationSections';
import { ImplementationVerificationSection } from './ImplementationVerificationSection';
import { ImplementationConflictSection } from './ImplementationConflictSection';
import type { ImplementationSummary } from './implementation-summary.types';

interface ImplementationTabProps {
  taskId: number;
  summary: ImplementationSummary | null;
  error: boolean;
  isLoading: boolean;
}

/**
 * Content of the 実装 tab.
 *
 * @param taskId - Task shown / タスクID
 * @param summary - Last successfully read summary / 直近の要約
 * @param error - The latest read failed / 直近の取得が失敗
 * @param isLoading - A read is in flight / 取得中
 */
export function ImplementationTab({ summary, error, isLoading }: ImplementationTabProps) {
  const t = useTranslations('workflowImplementation');
  return (
    <div className="space-y-5 text-sm text-zinc-700 dark:text-zinc-300">
      {error && (
        <p role="alert" className="text-red-600 dark:text-red-400">
          {t('loadFailed')}
        </p>
      )}
      {!summary && isLoading && (
        <p className="flex items-center gap-2 text-zinc-500 dark:text-zinc-400">
          <Spinner size="sm" />
          {t('loading')}
        </p>
      )}
      {summary && (
        <>
          {summary.conflict && <ImplementationConflictSection conflict={summary.conflict} />}
          <FilesSection files={summary.files} />
          <PlanSection plan={summary.plan} />
          <CommitsSection summary={summary} />
          <ImplementationVerificationSection verification={summary.verification} />
        </>
      )}
    </div>
  );
}
