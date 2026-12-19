'use client';
// result-doc-tabs

import { useMemo, useState } from 'react';
import type { DocKind, GenerateResult } from '../_types/types';

/** One generated document shown as a tab. / タブ1枚分の生成ドキュメント */
export interface DocTab {
  kind: DocKind;
  label: string;
  filename: string;
  content: string;
}

/**
 * Builds the generated-document tabs and tracks which one is active.
 * Only docs that were actually generated are surfaced; requirements/design are
 * optional (e.g. on the error fallback path).
 *
 * @param result - Generation result / 生成結果
 * @param t - Translation function / 翻訳関数
 * @param agentFileName - Agent guide file name used as tab label / エージェント案内のファイル名
 * @param agentPath - Agent guide path / エージェント案内のパス
 * @returns Visible tabs, the active tab and its setter / 表示タブ、選択中のタブ、切替関数
 */
export function useDocTabs(
  result: GenerateResult | null,
  t: (key: string) => string,
  agentFileName: string,
  agentPath: string,
) {
  const tabs = useMemo<DocTab[]>(() => {
    const defs: DocTab[] = [
      {
        kind: 'requirements',
        label: t('tabRequirements'),
        filename: 'docs/requirements.md',
        content: result?.requirements || '',
      },
      {
        kind: 'design',
        label: t('tabDesign'),
        filename: 'docs/design.md',
        content: result?.design || '',
      },
      {
        kind: 'adr',
        label: t('tabAdr'),
        filename: 'docs/adr/0001-architecture-decisions.md',
        content: result?.adr || '',
      },
      {
        kind: 'scaffold',
        label: t('tabScaffold'),
        filename: `${result?.scaffold?.length ?? 0} files at the project root`,
        // Concatenated with path headers so the whole skeleton can be copied in
        // one go; the backend writes each entry to its own validated path.
        content: (result?.scaffold ?? [])
          .map((f) => `// ===== ${f.path} =====\n${f.content}`)
          .join('\n\n'),
      },
      {
        kind: 'claude_md',
        label: agentFileName,
        filename: agentPath,
        content: result?.claude_md || '',
      },
    ];
    return defs.filter((d) => d.content.trim().length > 0);
  }, [result, t, agentFileName, agentPath]);

  const [activeKind, setActiveKind] = useState<DocKind>('requirements');
  const active = tabs.find((d) => d.kind === activeKind) || tabs[tabs.length - 1];

  return { tabs, active, setActiveKind };
}

interface ResultDocTabsProps {
  tabs: readonly DocTab[];
  active: DocTab | undefined;
  onSelect: (kind: DocKind) => void;
}

/**
 * Tab strip plus the active document's file name and body.
 *
 * @param props - ResultDocTabsProps / ResultDocTabsProps参照
 */
export function ResultDocTabs({ tabs, active, onSelect }: ResultDocTabsProps) {
  return (
    <>
      <div
        style={{
          display: 'flex',
          gap: 4,
          borderBottom: '1px solid var(--border)',
          marginBottom: 16,
          flexWrap: 'wrap',
        }}
      >
        {tabs.map((tab) => {
          const isActive = active?.kind === tab.kind;
          return (
            <button
              key={tab.kind}
              onClick={() => onSelect(tab.kind)}
              style={{
                background: 'transparent',
                border: 'none',
                borderBottom: `2px solid ${isActive ? 'var(--accent)' : 'transparent'}`,
                color: isActive ? 'var(--accent)' : 'var(--muted)',
                fontWeight: isActive ? 700 : 500,
                fontSize: 13,
                padding: '10px 16px',
                cursor: 'pointer',
                marginBottom: -1,
                transition: 'color .15s,border-color .15s',
              }}
            >
              {tab.label}
            </button>
          );
        })}
      </div>

      {active && (
        <>
          <div
            style={{
              fontSize: 11,
              fontFamily: "'JetBrains Mono',ui-monospace,monospace",
              color: 'var(--accent2)',
              marginBottom: 8,
            }}
          >
            {active.filename}
          </div>
          <div className="codebox">{active.content}</div>
        </>
      )}
    </>
  );
}
