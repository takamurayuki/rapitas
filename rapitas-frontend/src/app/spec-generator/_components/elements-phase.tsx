'use client';
// elements-phase

import React, { useState } from 'react';
import type { DynamicItem } from '../_types/types';
import { ELEMENTS, PROPOSED_ID_PREFIX } from '../_utils/constants';
import { PageWrap } from './page-wrap';
import { CheckIcon } from './icons';
import { CustomOptionInput } from './custom-option-input';
import { WizardIcon } from './wizard-icons';
import { ProposedOptions } from './proposed-options';
import { ConceptChip } from './concept-chip';
import { OptionCard, SelectMark } from './wizard-ui';

interface ElementsPhaseProps {
  topRef: React.RefObject<HTMLDivElement | null>;
  /** Translation function from use-wizard / use-wizardからの翻訳関数 */
  t: (key: string) => string;
  /** Currently selected element ids / 選択済み要素ID一覧 */
  selectedElements: string[];
  /** Element options (static catalog + user-added custom items) / 機能要素の選択肢（静的＋自由入力） */
  dynamicElements: DynamicItem[];
  proposedLoading?: boolean;
  proposedReason?: string;
  concept?: string;
  onChangeConcept?: (next: string) => void;
  /** Toggles an element selection by id / IDで要素選択を切り替える */
  onToggle: (id: string) => void;
  /** Adds a user-typed custom element / 自由入力の機能要素を追加 */
  onAddCustom: (label: string) => void;
  /** Advances to platform phase / プラットフォームフェーズへ進む */
  onNext: () => void;
  /** Returns to sub-genre phase / サブジャンルフェーズへ戻る */
  onBack: () => void;
}

/**
 * Elements multi-select grid with a free-input field for custom entries,
 * wrapped in the shared PageWrap layout. Options come from the local static
 * catalog — no per-selection AI call.
 *
 * @param props - ElementsPhaseProps / ElementsPhaseProps参照
 */
export function ElementsPhase({
  topRef,
  t,
  selectedElements,
  dynamicElements,
  proposedLoading,
  proposedReason,
  concept = '',
  onChangeConcept,
  onToggle,
  onAddCustom,
  onNext,
  onBack,
}: ElementsPhaseProps) {
  const elements =
    dynamicElements.length > 0
      ? dynamicElements
      : ELEMENTS.map((e) => ({
          id: e.id,
          icon: e.icon,
          label: t(`elem_${e.id}`),
        }));

  // One selection list, two headings: proposals carry the PROPOSED_ID_PREFIX.
  const proposed = elements.filter((e) => e.id.startsWith(PROPOSED_ID_PREFIX));
  const standard = elements.filter((e) => !e.id.startsWith(PROPOSED_ID_PREFIX));
  const hasProposals = proposed.length > 0 || proposedLoading || proposedReason;

  const [pulse, setPulse] = useState(false);
  const handleAdd = (label: string) => {
    onAddCustom(label);
    setPulse(true);
    setTimeout(() => setPulse(false), 400);
  };

  return (
    <PageWrap
      topRef={topRef}
      title={t('elementsTitle')}
      sub={t('elementsSub')}
      step={3}
      total={6}
      onBack={onBack}
      onNext={onNext}
      nextLabel={t('next')}
      canNext={true}
      backLabel={t('back')}
    >
      {onChangeConcept && <ConceptChip concept={concept} onChange={onChangeConcept} />}

      <ProposedOptions
        items={proposed}
        heading="この題材に効く機能要素"
        onPick={onToggle}
        selected={selectedElements}
        loading={proposedLoading}
        degradedReason={proposedReason}
      />

      {hasProposals && <div className="mb-2.5 text-[13px] font-semibold">定番の要素</div>}

      <div className="mb-4 grid grid-cols-2 gap-2.5">
        {standard.map((e) => {
          const isSel = selectedElements.includes(e.id);
          const isCustom = e.id.startsWith('custom_');
          return (
            <OptionCard
              key={e.id}
              selected={isSel}
              className={pulse && isCustom ? 'border-indigo-500!' : ''}
              onClick={() => onToggle(e.id)}
            >
              <SelectMark shape="square" selected={isSel}>
                <CheckIcon />
              </SelectMark>
              <div className="flex flex-1 items-center gap-2 text-sm font-semibold">
                <WizardIcon name={e.icon} size={16} />
                <span>{e.label || t('elem_' + e.id)}</span>
              </div>
            </OptionCard>
          );
        })}
      </div>

      <div className="mb-8">
        <CustomOptionInput
          placeholder={t('customElementPlaceholder')}
          addLabel={t('addCustom')}
          onAdd={handleAdd}
        />
      </div>
    </PageWrap>
  );
}
