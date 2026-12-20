'use client';
// generation-history

import { Button } from '@/components/ui/button/Button';
import { describeEntry, type GenerationEntry } from '../_hooks/useGenerationHistory';
import { MUTED } from './wizard-ui';

interface GenerationHistoryProps {
  /** Entries oldest first; the last one is what is on screen. / 古い順の履歴 */
  history: readonly GenerationEntry[];
  /** Restores one entry without regenerating. / 再生成せず復元する */
  onSelect: (entry: GenerationEntry) => void;
}

/**
 * Lists the packages this session generated so an earlier one can be restored.
 *
 * NOTE: shown because the wizard kept only the latest package, so returning to
 * a previous version meant another model call — and the new output is not even
 * guaranteed to match what the user remembered. Reported 2026-10-12.
 *
 * Renders nothing for a single entry: with one version there is nothing to
 * choose between, and an empty-looking panel would just add noise.
 */
export function GenerationHistory({ history, onSelect }: GenerationHistoryProps) {
  if (history.length < 2) return null;
  const currentRound = history[history.length - 1].round;

  return (
    <div className="mt-5 flex flex-col gap-2 rounded-lg border border-zinc-200 p-3.5 dark:border-zinc-800">
      <div className="text-[13px] font-semibold">生成履歴</div>
      <div className={`text-xs leading-relaxed ${MUTED}`}>
        この回で生成した版です。選び直しても再生成は走りません。
      </div>
      {[...history].reverse().map((entry) => {
        const isCurrent = entry.round === currentRound;
        return (
          <div
            key={entry.round}
            className={`flex flex-wrap items-center justify-between gap-2.5 rounded-lg border px-2.5 py-2 ${
              isCurrent ? 'border-indigo-500' : 'border-zinc-200 dark:border-zinc-800'
            }`}
          >
            <div className="text-xs leading-relaxed">
              <span className="font-semibold">{`${entry.round} 版目`}</span>
              <span className={MUTED}>{` — ${describeEntry(entry)}`}</span>
              {isCurrent && (
                <span className="text-indigo-600 dark:text-indigo-400">{' （表示中）'}</span>
              )}
            </div>
            {!isCurrent && (
              <Button variant="outline" size="sm" onClickAction={() => onSelect(entry)}>
                この版に戻す
              </Button>
            )}
          </div>
        );
      })}
    </div>
  );
}
