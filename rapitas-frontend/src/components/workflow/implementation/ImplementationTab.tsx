'use client';
// ImplementationTab

import { useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';
import { Code } from 'lucide-react';
import { Spinner } from '@/components/ui/spinner';
import { usePhaseFocusStore } from '@/feature/developer-mode/components/phase-timeline/phase-focus-store';
import { FilesSection, PlanSection, CommitsSection } from './ImplementationSections';
import { ImplementationVerificationSection } from './ImplementationVerificationSection';
import type { ImplementationSummary } from './implementation-summary.types';

// Long enough for a mounted PhaseTimeline to have taken the request.
const NOTICE_DELAY_MS = 300;

interface ImplementationTabProps {
  taskId: number;
  summary: ImplementationSummary | null;
  error: boolean;
  isLoading: boolean;
}

/** Link to the implement phase of the execution log, with a reason when absent. */
function ExecutionLogLink({ taskId }: { taskId: number }) {
  const t = useTranslations('workflowImplementation');
  const [clicked, setClicked] = useState(0);
  const [overdue, setOverdue] = useState(false);
  const pending = usePhaseFocusStore((s) => s.request?.taskId === taskId);

  useEffect(() => {
    if (!clicked) return;
    setOverdue(false);
    const timer = setTimeout(() => setOverdue(true), NOTICE_DELAY_MS);
    return () => clearTimeout(timer);
  }, [clicked]);

  const open = () => {
    usePhaseFocusStore.getState().requestImplement(taskId);
    document.getElementById('td-execution')?.scrollIntoView({ behavior: 'smooth' });
    setClicked((n) => n + 1);
  };

  return (
    <div className="flex flex-wrap items-center gap-2">
      <button
        type="button"
        onClick={open}
        className="flex items-center gap-1.5 rounded-md border border-zinc-300 px-3 py-1.5 text-sm text-indigo-600 hover:bg-zinc-50 dark:border-zinc-600 dark:text-indigo-400 dark:hover:bg-zinc-800"
      >
        <Code className="h-4 w-4" />
        {t('openExecutionLog')}
      </button>
      {overdue && pending && (
        <span role="status" className="text-xs text-amber-600 dark:text-amber-400">
          {t('noExecutionLog')}
        </span>
      )}
    </div>
  );
}

/**
 * Content of the 実装 tab.
 *
 * @param taskId - Task shown / タスクID
 * @param summary - Last successfully read summary / 直近の要約
 * @param error - The latest read failed / 直近の取得が失敗
 * @param isLoading - A read is in flight / 取得中
 */
export function ImplementationTab({ taskId, summary, error, isLoading }: ImplementationTabProps) {
  const t = useTranslations('workflowImplementation');
  return (
    <div className="space-y-5 text-sm text-zinc-700 dark:text-zinc-300">
      <ExecutionLogLink taskId={taskId} />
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
          <FilesSection files={summary.files} />
          <PlanSection plan={summary.plan} />
          <CommitsSection summary={summary} />
          <ImplementationVerificationSection verification={summary.verification} />
        </>
      )}
    </div>
  );
}
