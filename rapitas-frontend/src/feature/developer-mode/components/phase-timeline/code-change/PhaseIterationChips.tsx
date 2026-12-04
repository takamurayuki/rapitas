'use client';

/**
 * phase-timeline/code-change/PhaseIterationChips
 *
 * Round bar of the selected phase: the round switcher, plus a compact count of
 * rounds with and without a code change at its right end. Rounds that ended
 * without a code change are dimmed. Selection state is owned by the parent.
 */

import { useTranslations } from 'next-intl';
import type { PhaseCodeChange, PhaseIteration } from '../../../hooks/usePhaseTimeline';

export interface PhaseIterationChipsProps {
  iterations: PhaseIteration[];
  activeIterationNumber: number;
  onSelect: (iterationNumber: number) => void;
  /** Ended rounds by code change; absent outside the implement phase. */
  codeChangeCounts?: Record<PhaseCodeChange, number>;
}

/**
 * @param iterations - Rounds of the selected phase; chips appear from two / 選択中の段階の周回
 * @param activeIterationNumber - Selected round / 選択中の周回番号
 * @param onSelect - Chip click handler / チップ選択ハンドラ
 * @param codeChangeCounts - Rounds with and without a code change / コード修正あり・なしの回数
 */
export function PhaseIterationChips({
  iterations,
  activeIterationNumber,
  onSelect,
  codeChangeCounts,
}: PhaseIterationChipsProps) {
  const t = useTranslations('phaseTimeline');
  const showChips = iterations.length > 1;
  if (!showChips && !codeChangeCounts) return null;
  return (
    <div
      data-testid="phase-iteration-bar"
      className="flex items-center gap-1 border-b border-zinc-800 bg-zinc-950 px-3 py-1"
    >
      {showChips &&
        iterations.map((it) => {
          // A running round has not ended yet; `unknown` is not proof of no change.
          const dimmed = it.codeChange === 'unchanged' && it.status !== 'running';
          return (
            <button
              key={it.iterationNumber}
              type="button"
              onClick={() => onSelect(it.iterationNumber)}
              aria-pressed={it.iterationNumber === activeIterationNumber}
              title={dimmed ? t('codeChange.unchangedHint') : undefined}
              className={`rounded px-1.5 py-0.5 font-mono text-[10px] ${
                it.iterationNumber === activeIterationNumber
                  ? 'bg-zinc-700 text-zinc-100'
                  : 'text-zinc-500 hover:bg-zinc-800 hover:text-zinc-300'
              } ${dimmed ? 'opacity-50' : ''}`}
            >
              {t('iterationChip', { n: it.iterationNumber })}
            </button>
          );
        })}
      {codeChangeCounts && (
        <span className="ml-auto flex gap-2 whitespace-nowrap text-[10px] text-zinc-500">
          <span>{t('codeChange.changed', { count: codeChangeCounts.changed })}</span>
          <span>{t('codeChange.unchanged', { count: codeChangeCounts.unchanged })}</span>
          {codeChangeCounts.unknown > 0 && (
            <span>{t('codeChange.unknown', { count: codeChangeCounts.unknown })}</span>
          )}
        </span>
      )}
    </div>
  );
}
