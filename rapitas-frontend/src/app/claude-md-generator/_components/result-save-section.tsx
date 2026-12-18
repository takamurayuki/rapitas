'use client';
// result-save-section

import { useState } from 'react';
import type { GenerateResult } from '../_types/types';
import type { SetupPhase } from '../_hooks/useWizard';
import type { RepositoryResult } from '../_hooks/useThemeSetup';
import { AGENT_TARGETS } from '../_utils/constants';
import { SetupTargetFields } from './setup-target-fields';
import { ResultSetupStatus } from './result-setup-status';

type AgentTarget = (typeof AGENT_TARGETS)[number];

interface ResultSaveSectionProps {
  t: (key: string) => string;
  result: GenerateResult | null;
  setupPhase: SetupPhase;
  agentTarget: AgentTarget;
  agentTargetId: string;
  onSetAgentTarget: (id: string) => void;
  categoryId: number | null;
  onSetCategoryId: (id: number | null) => void;
  basePath: string;
  onSetBasePath: (v: string) => void;
  createdThemePath: string | null;
  setupError: string | null;
  repositoryResult?: RepositoryResult | null;
  onCreateTheme: (createRepository: boolean) => void;
  onResetSetup: () => void;
}

/**
 * Theme-creation (save) section: target agent, output fields, the private repository choice, the
 * degraded acknowledgement and the create button, or the progress/result states.
 *
 * @param props - ResultSaveSectionProps / ResultSaveSectionProps参照
 */
export function ResultSaveSection({
  t,
  result,
  setupPhase,
  agentTarget,
  agentTargetId,
  onSetAgentTarget,
  categoryId,
  onSetCategoryId,
  basePath,
  onSetBasePath,
  createdThemePath,
  setupError,
  repositoryResult,
  onCreateTheme,
  onResetSetup,
}: ResultSaveSectionProps) {
  /** Explicit consent to scaffold a template-only (degraded) package. */
  const [degradedAck, setDegradedAck] = useState(false);
  // An outward-facing action: off by default and cleared after every run, never persisted.
  const [createRepository, setCreateRepository] = useState(false);

  return (
    <div
      style={{
        marginTop: 24,
        padding: '20px 24px',
        border: '1px solid var(--border)',
        borderRadius: 12,
        background: 'var(--s1)',
      }}
    >
      <div
        style={{
          fontSize: 10,
          letterSpacing: '.12em',
          color: 'var(--accent)',
          marginBottom: 8,
        }}
      >
        {t('createThemeSection')}
      </div>
      <p style={{ color: 'var(--text)', fontSize: 14, lineHeight: 1.6, marginBottom: 16 }}>
        {t('createThemeDescription')}
      </p>

      {setupPhase === 'idle' && (
        <>
          <div style={{ marginBottom: 16 }}>
            <div
              style={{
                fontSize: 12,
                fontWeight: 600,
                color: 'var(--muted)',
                marginBottom: 8,
              }}
            >
              {t('targetAgentLabel')}
            </div>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginBottom: 8 }}>
              {AGENT_TARGETS.map((a) => {
                const sel = a.id === agentTargetId;
                return (
                  <button
                    key={a.id}
                    onClick={() => onSetAgentTarget(a.id)}
                    style={{
                      background: sel ? 'rgba(99,102,241,.12)' : 'transparent',
                      border: `1.5px solid ${sel ? 'var(--accent)' : 'var(--border)'}`,
                      color: sel ? 'var(--accent2)' : 'var(--muted)',
                      borderRadius: 9,
                      padding: '8px 14px',
                      fontSize: 13,
                      fontWeight: sel ? 700 : 500,
                      cursor: 'pointer',
                      fontFamily: 'inherit',
                      transition: 'all .15s',
                    }}
                  >
                    {a.label}
                  </button>
                );
              })}
            </div>
            <div
              style={{
                fontSize: 11,
                fontFamily: "'JetBrains Mono',ui-monospace,monospace",
                color: 'var(--accent2)',
              }}
            >
              {agentTarget.path}
            </div>
          </div>

          <SetupTargetFields
            categoryId={categoryId}
            onSetCategoryId={onSetCategoryId}
            basePath={basePath}
            onSetBasePath={onSetBasePath}
          />

          <label
            htmlFor="create-repository"
            style={{
              display: 'flex',
              gap: 8,
              alignItems: 'flex-start',
              fontSize: 13,
              lineHeight: 1.6,
              marginBottom: 12,
            }}
          >
            <input
              id="create-repository"
              type="checkbox"
              checked={createRepository}
              onChange={(e) => setCreateRepository(e.target.checked)}
              aria-labelledby="create-repository-text"
              style={{ marginTop: 3 }}
            />
            <span id="create-repository-text">{t('createRepositoryLabel')}</span>
          </label>

          {/* NOTE: A degraded result is a template scaffold whose every
              figure is invented. Scaffolding it creates a real project whose
              docs then become the source of auto-filed implementation tasks,
              so the step asks for an explicit acknowledgement rather than
              relying on the notice above being read. */}
          {result?.degraded && (
            <label
              htmlFor="degraded-ack"
              style={{
                display: 'flex',
                gap: 8,
                alignItems: 'flex-start',
                fontSize: 13,
                lineHeight: 1.6,
              }}
            >
              <input
                id="degraded-ack"
                type="checkbox"
                checked={degradedAck}
                onChange={(e) => setDegradedAck(e.target.checked)}
                aria-labelledby="degraded-ack-text"
                style={{ marginTop: 3 }}
              />
              <span id="degraded-ack-text">{t('degradedAck')}</span>
            </label>
          )}
          <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
            <button
              className="btn btn-p"
              onClick={() => {
                onCreateTheme(createRepository);
                setCreateRepository(false);
              }}
              disabled={!!result?.degraded && !degradedAck}
              title={result?.degraded && !degradedAck ? t('degradedBlocked') : undefined}
              style={{
                background: 'var(--green)',
                fontSize: 14,
                padding: '12px 24px',
                opacity: result?.degraded && !degradedAck ? 0.5 : undefined,
                cursor: result?.degraded && !degradedAck ? 'not-allowed' : undefined,
              }}
            >
              {t('createTheme')}
            </button>
          </div>
        </>
      )}

      <ResultSetupStatus
        t={t}
        setupPhase={setupPhase}
        createdThemePath={createdThemePath}
        setupError={setupError}
        repositoryResult={repositoryResult}
        onResetSetup={onResetSetup}
      />
    </div>
  );
}
