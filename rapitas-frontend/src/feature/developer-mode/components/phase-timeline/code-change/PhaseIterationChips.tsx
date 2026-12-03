'use client';

/**
 * phase-timeline/code-change/PhaseIterationChips
 *
 * Round switcher of the selected phase. Rounds that ended without a code change
 * are dimmed. Selection state is owned by the parent.
 */

import { useTranslations } from 'next-intl';
import type { PhaseIteration } from '../../../hooks/usePhaseTimeline';

export interface PhaseIterationChipsProps {
  iterations: PhaseIteration[];
  activeIterationNumber: number;
  onSelect: (iterationNumber: number) => void;
}

/**
 * @param iterations - Rounds of the selected phase; nothing is drawn below two / 選択中の段階の周回
 * @param activeIterationNumber - Selected round / 選択中の周回番号
 * @param onSelect - Chip click handler / チップ選択ハンドラ
 */
export function PhaseIterationChips({
  iterations,
  activeIterationNumber,
  onSelect,
}: PhaseIterationChipsProps) {
  const t = useTranslations('phaseTimeline');
  if (iterations.length <= 1) return null;
  return (
    <div className="flex items-center gap-1 border-b border-zinc-800 bg-zinc-950 px-3 py-1">
      {iterations.map((it) => {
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
    </div>
  );
}
