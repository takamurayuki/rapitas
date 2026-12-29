'use client';
/**
 * SchemaOverrideFields
 *
 * The block between the plan text and the dialog footer that lists the files
 * needing a human approval and takes the reason. Renders nothing for a plan
 * that needs no override.
 */
import { useTranslations } from 'next-intl';
import type { usePlanApprovalRequirements } from '@/hooks/workflow/usePlanApprovalRequirements';

interface SchemaOverrideFieldsProps {
  requirements: ReturnType<typeof usePlanApprovalRequirements>;
  disabled: boolean;
}

const BLOCK_CLASS = 'px-6 py-4 border-t border-zinc-200 dark:border-zinc-700';
const STEP_CLASS = 'px-2 py-0.5 border rounded-md';
const STEP_ON_CLASS = `${STEP_CLASS} border-indigo-600 dark:border-indigo-400 text-indigo-600 dark:text-indigo-400 font-semibold`;
const STEP_OFF_CLASS = `${STEP_CLASS} border-zinc-300 dark:border-zinc-600`;

/**
 * Target files and reason input of a plan that changes the database schema.
 *
 * @param requirements - State from usePlanApprovalRequirements / 承認に要る条件の状態
 * @param disabled - Locks the input while a request runs / 送信中は入力を止める
 */
export function SchemaOverrideFields({ requirements, disabled }: SchemaOverrideFieldsProps) {
  const t = useTranslations('workflow');
  const { status, schemaPaths, needsOverride, reason, setReason, reload } = requirements;

  if (status === 'loading') {
    return (
      <div className={`${BLOCK_CLASS} text-sm text-zinc-600 dark:text-zinc-400`}>
        {t('planApprovalModal.schemaGuard.loading')}
      </div>
    );
  }
  if (status === 'error') {
    return (
      <div
        role="alert"
        className="flex items-center gap-2 px-6 py-3 text-sm border-l-4 border-red-500 bg-red-50 dark:bg-red-900/20 text-red-700 dark:text-red-300"
      >
        <span>{t('planApprovalModal.schemaGuard.fetchFailed')}</span>
        <button
          type="button"
          onClick={reload}
          className="px-2 py-0.5 text-xs font-medium border border-zinc-300 dark:border-zinc-600 rounded-lg bg-white dark:bg-zinc-800 text-zinc-700 dark:text-zinc-300"
        >
          {t('retry')}
        </button>
      </div>
    );
  }
  if (!needsOverride) return null;

  return (
    <div className={BLOCK_CLASS}>
      <h3 className="text-sm font-semibold text-zinc-900 dark:text-white">
        {t('planApprovalModal.schemaGuard.title')}
      </h3>
      <div className="flex flex-wrap gap-2 my-2 text-xs text-zinc-600 dark:text-zinc-400">
        <span className={STEP_ON_CLASS}>{t('planApprovalModal.schemaGuard.stepCheck')}</span>
        <span className={STEP_ON_CLASS}>{t('planApprovalModal.schemaGuard.stepReason')}</span>
        <span className={reason.trim() ? STEP_ON_CLASS : STEP_OFF_CLASS}>
          {t('planApprovalModal.schemaGuard.stepApprove')}
        </span>
      </div>
      <p className="text-xs text-zinc-600 dark:text-zinc-400">
        {t('planApprovalModal.schemaGuard.filesLabel')}
      </p>
      <ul className="my-2 py-2 pr-2 pl-7 max-h-32 overflow-y-auto list-disc border border-zinc-200 dark:border-zinc-700 rounded-lg bg-zinc-50 dark:bg-zinc-900/40 text-zinc-800 dark:text-zinc-200">
        {schemaPaths.map((path) => (
          <li key={path} className="font-mono text-[13px] break-all">
            {path}
          </li>
        ))}
      </ul>
      <label
        htmlFor="schema-override-reason"
        className="block mt-2 mb-1 text-sm font-medium text-zinc-900 dark:text-white"
      >
        {t('planApprovalModal.schemaGuard.reasonLabel')}
      </label>
      <textarea
        id="schema-override-reason"
        value={reason}
        onChange={(e) => setReason(e.target.value)}
        placeholder={t('planApprovalModal.schemaGuard.reasonPlaceholder')}
        rows={3}
        disabled={disabled}
        className="w-full p-2 text-sm border border-zinc-400 dark:border-zinc-600 rounded-lg resize-none bg-white dark:bg-zinc-800 text-zinc-900 dark:text-white placeholder-zinc-500 dark:placeholder-zinc-400"
      />
      <p className="mt-1 text-xs text-zinc-600 dark:text-zinc-400">
        {t('planApprovalModal.schemaGuard.reasonNote')}
      </p>
    </div>
  );
}
