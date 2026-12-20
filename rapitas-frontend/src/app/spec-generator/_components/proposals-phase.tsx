'use client';
// proposals-phase

import React from 'react';
import { Star } from 'lucide-react';
import type { AppProposal } from '../_types/types';
import { Button } from '@/components/ui/button/Button';
import { CheckIcon } from './icons';
import { MUTED, PAGE, SURFACE, selectableClass } from './wizard-ui';

interface ProposalsPhaseProps {
  topRef: React.RefObject<HTMLDivElement | null>;
  /** Translation function from use-wizard / use-wizardからの翻訳関数 */
  t: (key: string) => string;
  proposals: AppProposal[];
  aiErrorMessage: string;
  pickedProp: AppProposal | null;
  onPick: (proposal: AppProposal) => void;
  /** Re-runs AI proposal generation with the same answers / 同じ回答でAI提案生成を再実行する */
  onRegenerate: () => void;
  /** Generates the final CLAUDE.md for the picked proposal / 選択した提案のCLAUDE.mdを生成する */
  onGenerate: () => void;
}

/**
 * Returns the badge classes for a given difficulty string.
 *
 * @param d - difficulty value: 'easy' | 'medium' | 'hard' / 難易度値
 * @returns class string / クラス文字列
 */
function diffClass(d: string): string {
  if (d === 'easy') return 'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400';
  if (d === 'medium') return 'bg-amber-500/10 text-amber-600 dark:text-amber-400';
  return 'bg-red-500/10 text-red-600 dark:text-red-400';
}

/**
 * Proposals list view with pick interaction, empty-state handling, and navigation buttons.
 *
 * @param props - ProposalsPhaseProps / ProposalsPhaseProps参照
 */
export function ProposalsPhase({
  topRef,
  t,
  proposals,
  aiErrorMessage,
  pickedProp,
  onPick,
  onRegenerate,
  onGenerate,
}: ProposalsPhaseProps) {
  return (
    <div className={`${PAGE} px-5 py-10`}>
      <div className="mx-auto max-w-[680px]" ref={topRef}>
        <div className="mb-8">
          <div className="mb-2 text-[10px] tracking-[.18em] text-indigo-600 dark:text-indigo-400">
            STEP 5 / 5
          </div>
          <h2 className="mb-1.5 text-2xl font-semibold">{t('proposalsTitle')}</h2>
          <p className={`text-[13px] ${MUTED}`}>{t('proposalsDescription')}</p>
        </div>

        {proposals.length === 0 && (
          <div className={`mb-8 px-6 py-8 text-center ${SURFACE}`}>
            <div className="mb-3 text-[32px]">&#x26A0;&#xFE0F;</div>
            {aiErrorMessage ? (
              <p className="mb-5 rounded-lg border border-red-500/20 bg-red-500/10 px-4 py-3 text-[13px] leading-relaxed text-red-600 dark:text-red-400">
                {aiErrorMessage}
              </p>
            ) : (
              <p className={`mb-5 text-[13px] leading-loose ${MUTED}`}>{t('proposalsEmpty')}</p>
            )}
            <Button variant="primary" onClickAction={onRegenerate}>
              {t('retry')}
            </Button>
          </div>
        )}

        <div className="mb-8 flex flex-col gap-4">
          {proposals.map((p) => {
            const picked = pickedProp?.id === p.id;
            return (
              <div
                key={p.id}
                data-selected={picked}
                className={`relative cursor-pointer rounded-lg border px-6 py-5 transition-colors ${selectableClass(picked)}`}
                onClick={() => onPick(p)}
              >
                <div className="mb-2.5 flex items-start justify-between">
                  <div className="flex items-center gap-2.5">
                    <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-indigo-200 bg-indigo-50 text-base font-semibold text-indigo-700 dark:border-indigo-500/30 dark:bg-indigo-500/10 dark:text-indigo-300">
                      {p.id}
                    </div>
                    <div>
                      <div className="text-[17px] font-semibold">{p.name}</div>
                      <div className="mt-px text-xs text-indigo-600 dark:text-indigo-400">
                        {p.tagline}
                      </div>
                    </div>
                  </div>
                  <span
                    className={`shrink-0 rounded-md px-2.5 py-0.5 text-[11px] font-semibold ${diffClass(p.difficulty)}`}
                  >
                    {p.difficulty === 'easy'
                      ? t('difficultyEasy')
                      : p.difficulty === 'medium'
                        ? t('difficultyMedium')
                        : t('difficultyHard')}
                  </span>
                </div>

                <p className={`mb-2.5 text-[13px] leading-relaxed ${MUTED}`}>{p.concept}</p>
                <div className="mb-2.5 flex items-center gap-1.5 text-xs text-indigo-600 dark:text-indigo-400">
                  <Star size={13} strokeWidth={1.75} className="shrink-0" />
                  <span>{p.unique}</span>
                </div>
                <div className="flex flex-wrap gap-2">
                  {(p.tech_hint || []).map((hint) => (
                    <span
                      key={hint}
                      className="rounded-md border border-indigo-200 bg-indigo-50 px-2.5 py-0.5 text-[10px] font-semibold text-indigo-700 dark:border-indigo-500/30 dark:bg-indigo-500/10 dark:text-indigo-300"
                    >
                      {hint}
                    </span>
                  ))}
                </div>

                {picked && (
                  <div className="absolute right-3.5 top-3.5 flex h-[22px] w-[22px] items-center justify-center rounded-full bg-indigo-600">
                    <CheckIcon />
                  </div>
                )}
              </div>
            );
          })}
        </div>

        <div className="flex flex-wrap justify-between gap-3">
          <Button variant="outline" onClickAction={onRegenerate}>
            {t('otherProposals')}
          </Button>
          <Button variant="primary" disabled={!pickedProp} onClickAction={onGenerate}>
            {t('generateClaudeMd')}
          </Button>
        </div>
      </div>
    </div>
  );
}
