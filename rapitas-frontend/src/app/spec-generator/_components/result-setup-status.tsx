'use client';
// result-setup-status

import { CheckCircle2, Loader2, XCircle } from 'lucide-react';
import { Button } from '@/components/ui/button/Button';
import { MUTED } from './wizard-ui';
import type { SetupPhase } from '../_hooks/useWizard';
import type { RepositoryResult } from '../_hooks/useThemeSetup';

interface ResultSetupStatusProps {
  t: (key: string) => string;
  setupPhase: SetupPhase;
  createdThemePath: string | null;
  setupError: string | null;
  repositoryResult?: RepositoryResult | null;
  onResetSetup: () => void;
}

// NOTE: The backend's `reason` is Japanese prose, so the screen translates the code instead.
const REASON_KEYS = {
  name_exists: 'repositoryExists',
  invalid_name: 'repositoryReasonInvalidName',
  gh_unavailable: 'repositoryReasonGhUnavailable',
  gh_unauthenticated: 'repositoryReasonGhUnauthenticated',
  lookup_failed: 'repositoryReasonLookupFailed',
  create_failed: 'repositoryReasonCreateFailed',
  push_failed: 'repositoryReasonPushFailed',
  url_save_failed: 'repositoryReasonUrlSaveFailed',
} as const;

/** One line telling what happened to the private repository. */
function RepositoryLine({ t, result }: { t: (key: string) => string; result: RepositoryResult }) {
  let color = 'text-emerald-600 dark:text-emerald-400';
  let text: string;
  if (result.status === 'created') {
    text = `${t('repositoryCreated')}${result.url}`;
  } else {
    const reason = `${t(REASON_KEYS[result.code])}${result.detail ? ` (${result.detail})` : ''}`;
    color =
      result.status === 'exists'
        ? 'text-amber-600 dark:text-amber-400'
        : 'text-red-600 dark:text-red-400';
    if (result.status === 'exists') text = reason;
    else if (result.status === 'failed') text = `${t('repositoryFailed')}${reason}`;
    else text = `${reason}${t('repositoryLeftover')}`;
  }
  return (
    <p className={`mb-3 text-[13px] leading-relaxed [overflow-wrap:anywhere] ${color}`}>{text}</p>
  );
}

/**
 * Loading / success / error display of the theme-creation step.
 * Renders nothing for the idle phase (the save section owns the form).
 *
 * @param props - ResultSetupStatusProps / ResultSetupStatusProps参照
 */
export function ResultSetupStatus({
  t,
  setupPhase,
  createdThemePath,
  setupError,
  repositoryResult,
  onResetSetup,
}: ResultSetupStatusProps) {
  return (
    <>
      {setupPhase === 'loading' && (
        <div className="flex items-center gap-3">
          <Loader2 className="h-5 w-5 animate-spin text-indigo-600 dark:text-indigo-400" />
          <span className="text-sm">{t('creatingTheme')}</span>
        </div>
      )}

      {setupPhase === 'success' && (
        <div>
          <div className="mb-2 flex items-center gap-1.5 text-sm font-semibold text-emerald-600 dark:text-emerald-400">
            <CheckCircle2 size={16} strokeWidth={1.75} /> {t('themeCreated')}
          </div>
          <p className={`mb-3 text-xs ${MUTED}`}>{t('themeCreatedDescription')}</p>
          {createdThemePath && (
            <div className="mb-3 rounded-md bg-zinc-100 px-3 py-2 font-mono text-[11px] text-indigo-600 dark:bg-zinc-800 dark:text-indigo-400">
              {createdThemePath}
            </div>
          )}
          {repositoryResult && <RepositoryLine t={t} result={repositoryResult} />}
          <div className="flex justify-end">
            <Button variant="outline" size="sm" onClickAction={onResetSetup}>
              {t('createAnother')}
            </Button>
          </div>
        </div>
      )}

      {setupPhase === 'error' && (
        <div>
          <div className="mb-2 flex items-center gap-1.5 text-sm font-semibold text-red-600 dark:text-red-400">
            <XCircle size={16} strokeWidth={1.75} /> {t('themeCreateError')}
          </div>
          {setupError && <p className={`mb-3 text-xs ${MUTED}`}>{setupError}</p>}
          <Button variant="outline" size="sm" onClickAction={onResetSetup}>
            {t('retry')}
          </Button>
        </div>
      )}
    </>
  );
}
