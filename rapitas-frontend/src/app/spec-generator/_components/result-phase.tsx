'use client';
// result-phase

import React, { useState } from 'react';
import type { AppProposal, GenerateResult } from '../_types/types';
import type { SetupPhase } from '../_hooks/useWizard';
import type { RepositoryResult } from '../_hooks/useThemeSetup';
import { GLOBAL_CSS } from '../_utils/styles';
import { AGENT_TARGETS } from '../_utils/constants';
import { GenerationHistory } from './generation-history';
import { ResultScoreBand } from './result-score-band';
import { ResultDocTabs, useDocTabs } from './result-doc-tabs';
import { ResultSaveSection } from './result-save-section';
import type { GenerationEntry } from '../_hooks/useGenerationHistory';

interface ResultPhaseProps {
  topRef: React.RefObject<HTMLDivElement | null>;
  /** Translation function from use-wizard / use-wizardからの翻訳関数 */
  t: (key: string) => string;
  pickedProp: AppProposal | null;
  result: GenerateResult | null;
  setupPhase: SetupPhase;
  /** id of the primary agent the repo targets / 対象エージェントID */
  agentTargetId: string;
  /** Selects the primary agent (decides the guide file name/path) / 対象エージェントを選択 */
  onSetAgentTarget: (id: string) => void;
  /** Chosen category id; null lets the backend fall back to 開発 / 選択カテゴリ（nullで開発にフォールバック） */
  categoryId: number | null;
  onSetCategoryId: (id: number | null) => void;
  /** Parent directory for the scaffolded project; empty uses ~/Projects / 出力先の親ディレクトリ（空で ~/Projects） */
  basePath: string;
  onSetBasePath: (v: string) => void;
  createdThemePath: string | null;
  setupError: string | null;
  /** Outcome of the private repository step; null when it was not chosen. / リポジトリ作成の結果 */
  repositoryResult?: RepositoryResult | null;
  onRestart: () => void;
  onCreateTheme: (createRepository: boolean) => void;
  onResetSetup: () => void;
  /** Packages generated this session, oldest first. / 今回の生成履歴 */
  history?: readonly GenerationEntry[];
  /** Restores one entry without regenerating. / 再生成せず復元する */
  onSelectGeneration?: (entry: GenerationEntry) => void;
}

/**
 * Result screen presenting the generated 4-document package (requirements,
 * design, ADRs, CLAUDE.md) in tabs with per-tab copy, plus the theme-creation
 * action that scaffolds and git-inits the repository.
 *
 * @param props - ResultPhaseProps / ResultPhaseProps参照
 */
export function ResultPhase({
  topRef,
  t,
  pickedProp,
  result,
  setupPhase,
  agentTargetId,
  onSetAgentTarget,
  categoryId,
  onSetCategoryId,
  basePath,
  onSetBasePath,
  createdThemePath,
  setupError,
  repositoryResult,
  onRestart,
  onCreateTheme,
  onResetSetup,
  history,
  onSelectGeneration,
}: ResultPhaseProps) {
  const agentTarget = AGENT_TARGETS.find((a) => a.id === agentTargetId) || AGENT_TARGETS[0];
  // The agent guide's tab label/path follow the chosen primary agent.
  const agentFileName = agentTarget.path.split('/').pop() || agentTarget.path;

  const { tabs, active, setActiveKind } = useDocTabs(result, t, agentFileName, agentTarget.path);
  const [copied, setCopied] = useState(false);

  const handleCopyActive = () => {
    if (!active) return;
    navigator.clipboard.writeText(active.content);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  return (
    <div
      className="cmd-gen"
      style={{
        minHeight: 'calc(100vh - 4rem - 1px)',
        background: 'var(--bg)',
        padding: '40px 20px',
      }}
    >
      <style>{GLOBAL_CSS}</style>
      <div style={{ maxWidth: 820, margin: '0 auto' }} className="fade" ref={topRef}>
        {/* Header row */}
        <div
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'flex-start',
            marginBottom: 28,
            flexWrap: 'wrap',
            gap: 16,
          }}
        >
          <div>
            <div
              style={{
                fontSize: 10,
                letterSpacing: '.18em',
                color: 'var(--accent)',
                marginBottom: 6,
              }}
            >
              {t('resultLabel')}
            </div>
            <h2 style={{ fontSize: 26, fontWeight: 800, whiteSpace: 'pre-line' }}>
              {(t as (k: string, v?: Record<string, unknown>) => string)('resultTitle', {
                name: pickedProp?.name ?? '',
              })}
            </h2>
          </div>
          <div style={{ display: 'flex', gap: 10 }}>
            <button
              className="btn btn-p"
              onClick={handleCopyActive}
              style={{ background: copied ? 'var(--green)' : undefined }}
            >
              {copied ? t('copyDone') : t('copy')}
            </button>
            <button className="btn btn-g" onClick={onRestart}>
              {t('restart')}
            </button>
          </div>
        </div>

        <ResultScoreBand t={t} result={result} />

        <ResultDocTabs tabs={tabs} active={active} onSelect={setActiveKind} />

        <ResultSaveSection
          t={t}
          result={result}
          setupPhase={setupPhase}
          agentTarget={agentTarget}
          agentTargetId={agentTargetId}
          onSetAgentTarget={onSetAgentTarget}
          categoryId={categoryId}
          onSetCategoryId={onSetCategoryId}
          basePath={basePath}
          onSetBasePath={onSetBasePath}
          createdThemePath={createdThemePath}
          setupError={setupError}
          repositoryResult={repositoryResult}
          onCreateTheme={onCreateTheme}
          onResetSetup={onResetSetup}
        />

        {history && onSelectGeneration && (
          <GenerationHistory history={history} onSelect={onSelectGeneration} />
        )}

        <p
          style={{
            color: 'var(--dimmed)',
            fontSize: 11,
            marginTop: 14,
            textAlign: 'center',
            fontFamily: "'JetBrains Mono',ui-monospace,monospace",
          }}
        >
          {t('saveInstruction')}
        </p>
      </div>
    </div>
  );
}
