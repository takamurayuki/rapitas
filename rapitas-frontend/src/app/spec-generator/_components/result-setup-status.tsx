'use client';
// result-setup-status

import { CheckCircle2, XCircle } from 'lucide-react';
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
  let color = 'var(--green)';
  let text: string;
  if (result.status === 'created') {
    text = `${t('repositoryCreated')}${result.url}`;
  } else {
    const reason = `${t(REASON_KEYS[result.code])}${result.detail ? ` (${result.detail})` : ''}`;
    color = result.status === 'exists' ? 'var(--amber)' : 'var(--red)';
    if (result.status === 'exists') text = reason;
    else if (result.status === 'failed') text = `${t('repositoryFailed')}${reason}`;
    else text = `${reason}${t('repositoryLeftover')}`;
  }
  return (
    <p style={{ color, fontSize: 13, lineHeight: 1.6, marginBottom: 12, overflowWrap: 'anywhere' }}>
      {text}
    </p>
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
        <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
          <div className="spin" style={{ width: 20, height: 20 }} />
          <span style={{ color: 'var(--text)', fontSize: 14 }}>{t('creatingTheme')}</span>
        </div>
      )}

      {setupPhase === 'success' && (
        <div>
          <div
            style={{
              color: 'var(--green)',
              fontSize: 14,
              marginBottom: 8,
              fontWeight: 600,
              display: 'flex',
              alignItems: 'center',
              gap: 6,
            }}
          >
            <CheckCircle2 size={16} strokeWidth={1.75} /> {t('themeCreated')}
          </div>
          <p style={{ color: 'var(--muted)', fontSize: 12, marginBottom: 12 }}>
            {t('themeCreatedDescription')}
          </p>
          {createdThemePath && (
            <div
              style={{
                background: 'var(--s2)',
                padding: '8px 12px',
                borderRadius: 6,
                fontSize: 11,
                fontFamily: "'JetBrains Mono',ui-monospace,monospace",
                color: 'var(--accent2)',
                marginBottom: 12,
              }}
            >
              {createdThemePath}
            </div>
          )}
          {repositoryResult && <RepositoryLine t={t} result={repositoryResult} />}
          <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
            <button
              className="btn btn-outline"
              onClick={onResetSetup}
              style={{ fontSize: 12, padding: '8px 16px' }}
            >
              {t('createAnother')}
            </button>
          </div>
        </div>
      )}

      {setupPhase === 'error' && (
        <div>
          <div
            style={{
              color: 'var(--red)',
              fontSize: 14,
              marginBottom: 8,
              fontWeight: 600,
              display: 'flex',
              alignItems: 'center',
              gap: 6,
            }}
          >
            <XCircle size={16} strokeWidth={1.75} /> {t('themeCreateError')}
          </div>
          {setupError && (
            <p style={{ color: 'var(--muted)', fontSize: 12, marginBottom: 12 }}>{setupError}</p>
          )}
          <button
            className="btn btn-outline"
            onClick={onResetSetup}
            style={{ fontSize: 12, padding: '8px 16px' }}
          >
            {t('retry')}
          </button>
        </div>
      )}
    </>
  );
}
