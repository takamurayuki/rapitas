'use client';
// result-setup-status

import { CheckCircle2, XCircle } from 'lucide-react';
import type { SetupPhase } from '../_hooks/useWizard';

interface ResultSetupStatusProps {
  t: (key: string) => string;
  setupPhase: SetupPhase;
  createdThemePath: string | null;
  setupError: string | null;
  onResetSetup: () => void;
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
          <button
            className="btn btn-outline"
            onClick={onResetSetup}
            style={{ fontSize: 12, padding: '8px 16px' }}
          >
            {t('createAnother')}
          </button>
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
