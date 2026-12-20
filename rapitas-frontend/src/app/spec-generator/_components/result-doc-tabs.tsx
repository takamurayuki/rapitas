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
      <div className="mb-4 flex flex-wrap gap-1 border-b border-zinc-200 dark:border-zinc-800">
        {tabs.map((tab) => {
          const isActive = active?.kind === tab.kind;
          return (
            <button
              key={tab.kind}
              onClick={() => onSelect(tab.kind)}
              className={`-mb-px cursor-pointer border-b-2 px-4 py-2.5 text-[13px] transition-colors ${
                isActive
                  ? 'border-indigo-600 font-semibold text-indigo-600 dark:border-indigo-400 dark:text-indigo-400'
                  : 'border-transparent font-medium text-zinc-600 dark:text-zinc-400'
              }`}
            >
              {tab.label}
            </button>
          );
        })}
      </div>

      {active && (
        <>
          <div className="mb-2 font-mono text-[11px] text-indigo-600 dark:text-indigo-400">
            {active.filename}
          </div>
          <div className="max-h-[540px] overflow-y-auto whitespace-pre-wrap rounded-lg border border-zinc-200 bg-zinc-100 p-6 font-mono text-xs leading-loose text-zinc-700 dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-300">
            {active.content}
          </div>
        </>
      )}
    </>
  );
}
