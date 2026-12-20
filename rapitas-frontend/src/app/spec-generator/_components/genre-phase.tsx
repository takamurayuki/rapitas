'use client';
// genre-phase

import React from 'react';
import { GENRES } from '../_utils/constants';
import { PageWrap } from './page-wrap';
import { WizardIcon } from './wizard-icons';
import type { DynamicItem } from '../_types/types';
import { ProposedOptions } from './proposed-options';
import { ConceptChip } from './concept-chip';
import { OptionCard } from './wizard-ui';

interface GenrePhaseProps {
  topRef: React.RefObject<HTMLDivElement | null>;
  /** Translation function from use-wizard / use-wizardからの翻訳関数 */
  t: (key: string) => string;
  /**
   * Called when a genre card is clicked; receives the genre id.
   * Triggers AI sub-genre suggestions and advances to the sub phase.
   * / ジャンルカードクリック時のコールバック。サブジャンル取得後にsubフェーズへ遷移する。
   */
  onSelectGenre: (genreId: string) => void;
  /** Options proposed from the concept. / 題材からの提案 */
  proposed?: readonly DynamicItem[];
  proposedLoading?: boolean;
  proposedReason?: string;
  concept?: string;
  onChangeConcept?: (next: string) => void;
}

/**
 * Genre selection grid wrapped in the shared PageWrap layout.
 *
 * @param topRef - scroll anchor ref / スクロールアンカーref
 * @param t - translation function / 翻訳関数
 * @param onSelectGenre - genre selection callback / ジャンル選択コールバック
 */
export function GenrePhase({
  topRef,
  t,
  onSelectGenre,
  proposed = [],
  proposedLoading,
  proposedReason,
  concept = '',
  onChangeConcept,
}: GenrePhaseProps) {
  const hasProposals = proposed.length > 0 || proposedLoading || proposedReason;
  return (
    <PageWrap topRef={topRef} title={t('genreTitle')} sub={t('genreSub')} step={1} total={6}>
      {onChangeConcept && <ConceptChip concept={concept} onChange={onChangeConcept} />}

      <ProposedOptions
        items={proposed}
        heading="お題に合わせた提案"
        onPick={onSelectGenre}
        loading={proposedLoading}
        degradedReason={proposedReason}
      />

      {hasProposals && <div className="mb-2.5 text-[13px] font-semibold">定番から選ぶ</div>}

      <div className="mb-9 grid grid-cols-3 gap-2.5">
        {GENRES.map((g) => (
          <OptionCard key={g.id} onClick={() => onSelectGenre(g.id)} className="gap-2.5!">
            <span className="flex shrink-0 text-indigo-600 dark:text-indigo-400">
              <WizardIcon name={g.icon} size={20} />
            </span>
            <span className="text-sm font-semibold">{t('genre_' + g.id)}</span>
          </OptionCard>
        ))}
      </div>
    </PageWrap>
  );
}
