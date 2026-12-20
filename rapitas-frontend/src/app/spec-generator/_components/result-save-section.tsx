'use client';
// result-save-section

import { useState } from 'react';
import type { GenerateResult } from '../_types/types';
import type { SetupPhase } from '../_hooks/useWizard';
import type { RepositoryResult } from '../_hooks/useThemeSetup';
import { AGENT_TARGETS } from '../_utils/constants';
import { SetupTargetFields } from './setup-target-fields';
import { ResultSetupStatus } from './result-setup-status';
import { Button } from '@/components/ui/button/Button';
import { MUTED, SURFACE, chipClass } from './wizard-ui';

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
    <div className={`mt-6 px-6 py-5 ${SURFACE}`}>
      <div className="mb-2 text-[10px] tracking-[.12em] text-indigo-600 dark:text-indigo-400">
        {t('createThemeSection')}
      </div>
      <p className="mb-4 text-sm leading-relaxed">{t('createThemeDescription')}</p>

      {setupPhase === 'idle' && (
        <>
          <div className="mb-4">
            <div className={`mb-2 text-xs font-semibold ${MUTED}`}>{t('targetAgentLabel')}</div>
            <div className="mb-2 flex flex-wrap gap-2">
              {AGENT_TARGETS.map((a) => (
                <button
                  key={a.id}
                  onClick={() => onSetAgentTarget(a.id)}
                  className={`px-3.5 py-2 text-[13px] ${chipClass(a.id === agentTargetId)}`}
                >
                  {a.label}
                </button>
              ))}
            </div>
            <div className="font-mono text-[11px] text-indigo-600 dark:text-indigo-400">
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
            className="mb-3 flex items-start gap-2 text-[13px] leading-relaxed"
          >
            <input
              id="create-repository"
              type="checkbox"
              checked={createRepository}
              onChange={(e) => setCreateRepository(e.target.checked)}
              aria-labelledby="create-repository-text"
              className="mt-[3px] accent-indigo-600"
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
              className="flex items-start gap-2 text-[13px] leading-relaxed"
            >
              <input
                id="degraded-ack"
                type="checkbox"
                checked={degradedAck}
                onChange={(e) => setDegradedAck(e.target.checked)}
                aria-labelledby="degraded-ack-text"
                className="mt-[3px] accent-indigo-600"
              />
              <span id="degraded-ack-text">{t('degradedAck')}</span>
            </label>
          )}
          <div className="flex justify-end">
            <Button
              variant="primary"
              onClickAction={() => {
                onCreateTheme(createRepository);
                setCreateRepository(false);
              }}
              disabled={!!result?.degraded && !degradedAck}
              title={result?.degraded && !degradedAck ? t('degradedBlocked') : undefined}
              className="disabled:pointer-events-auto!"
            >
              {t('createTheme')}
            </Button>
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
