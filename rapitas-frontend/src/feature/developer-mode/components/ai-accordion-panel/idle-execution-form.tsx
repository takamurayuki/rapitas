'use client';
/**
 * IdleExecutionForm
 *
 * Settings shown before a task's first run in the AI accordion panel: the base
 * branch (where the work is cut from and where the PR goes) and the branch
 * name, always visible on one compact block instead of behind a 詳細設定 toggle.
 * Presentational only — all state is lifted to the parent.
 *
 * NOTE: The per-run instruction box was removed (2026-11-29). Instructions live
 * in the task description, so every run, retry and the record see the same
 * text; a run-only instruction was not kept anywhere the next phase could read.
 */

import { useTranslations } from 'next-intl';
import { Sparkles, GitBranch } from 'lucide-react';

export type IdleExecutionFormProps = {
  optimizedPrompt?: string | null;
  branchName: string;
  baseBranch: string;
  baseBranches: string[];
  onSetBranchName: (v: string) => void;
  onSetBaseBranch: (v: string) => void;
};

const FIELD =
  'w-full min-w-0 rounded border border-zinc-200 bg-white px-2 py-1 font-mono text-xs focus:border-indigo-400 focus:outline-none dark:border-zinc-700 dark:bg-zinc-800';
const LABEL = 'mb-1 flex items-baseline gap-1 text-[11px] text-zinc-600 dark:text-zinc-300';
const HINT = 'text-[10px] text-zinc-500 dark:text-zinc-500';

/**
 * Run settings before the first execution.
 *
 * @param props - Lifted branch state and setters / 持ち上げたブランチの状態とセッター
 */
export function IdleExecutionForm({
  optimizedPrompt,
  branchName,
  baseBranch,
  baseBranches,
  onSetBranchName,
  onSetBaseBranch,
}: IdleExecutionFormProps) {
  const t = useTranslations('devMode.idleExecutionForm');

  return (
    <section
      data-testid="idle-execution-settings"
      className="space-y-2 rounded-lg border border-zinc-200 p-2.5 dark:border-zinc-700"
    >
      <div className="flex items-center justify-between gap-2">
        <h4 className="flex items-center gap-1 text-xs font-medium text-zinc-700 dark:text-zinc-200">
          <GitBranch className="h-3 w-3" />
          {t('settingsTitle')}
        </h4>
        {optimizedPrompt && (
          <span className="flex items-center gap-1 text-[10px] text-green-600 dark:text-green-400">
            <Sparkles className="h-2.5 w-2.5" />
            {t('optimizedPromptApplied')}
          </span>
        )}
      </div>

      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        {/* Base branch first: it decides where the PR goes, so it is the one
            setting worth checking before every run. */}
        <div className="min-w-0">
          <label className={LABEL}>
            {t('baseBranchLabel')}
            <span className={HINT}>{t('baseBranchHint')}</span>
          </label>
          {baseBranches.length > 0 ? (
            <select
              value={baseBranch}
              onChange={(e) => onSetBaseBranch(e.target.value)}
              className={FIELD}
              aria-label={t('baseBranchLabel')}
            >
              {baseBranches.map((b) => (
                <option key={b} value={b}>
                  {b}
                </option>
              ))}
            </select>
          ) : (
            <input
              type="text"
              value={baseBranch}
              onChange={(e) => onSetBaseBranch(e.target.value)}
              placeholder="develop"
              className={FIELD}
              aria-label={t('baseBranchLabel')}
            />
          )}
        </div>
        <div className="min-w-0">
          <label className={LABEL}>
            {t('branchNameLabel')}
            <span className={HINT}>{t('branchNameHint')}</span>
          </label>
          <input
            type="text"
            value={branchName}
            onChange={(e) => onSetBranchName(e.target.value)}
            placeholder={t('branchNamePlaceholder')}
            className={FIELD}
            aria-label={t('branchNameLabel')}
          />
        </div>
      </div>

      <p className={HINT}>{t('instructionsInTask')}</p>
    </section>
  );
}
