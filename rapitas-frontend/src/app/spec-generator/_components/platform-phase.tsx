'use client';
// platform-phase

import React from 'react';
import { PLATFORMS, SCALES, PRIORITIES } from '../_utils/constants';
import { PageWrap } from './page-wrap';
import { DotIcon } from './icons';
import { WizardIcon } from './wizard-icons';
import { Button } from '@/components/ui/button/Button';
import { MUTED, OptionCard, SelectMark } from './wizard-ui';

interface PlatformPhaseProps {
  topRef: React.RefObject<HTMLDivElement | null>;
  /** Translation function from use-wizard / use-wizardからの翻訳関数 */
  t: (key: string) => string;
  localPlatform: string | null;
  localScale: string | null;
  localPrio: string | null;
  onSetPlatform: (id: string) => void;
  onSetScale: (id: string) => void;
  onSetPrio: (id: string) => void;
  /** Commits selections and triggers AI proposal generation / 選択を確定してAI提案生成を実行する */
  onGenerate: () => void;
  /** Returns to elements phase / 要素フェーズへ戻る */
  onBack: () => void;
}

/**
 * Platform, scale, and priority selection form wrapped in the shared PageWrap layout.
 *
 * @param props - PlatformPhaseProps / PlatformPhaseProps参照
 */
export function PlatformPhase({
  topRef,
  t,
  localPlatform,
  localScale,
  localPrio,
  onSetPlatform,
  onSetScale,
  onSetPrio,
  onGenerate,
  onBack,
}: PlatformPhaseProps) {
  const canGo = localPlatform && localScale && localPrio;
  const groups = [
    {
      question: 'platformQuestion',
      prefix: 'plat_',
      items: PLATFORMS,
      value: localPlatform,
      set: onSetPlatform,
      spacing: 'mb-7',
    },
    {
      question: 'scaleQuestion',
      prefix: 'scale_',
      items: SCALES,
      value: localScale,
      set: onSetScale,
      spacing: 'mb-7',
    },
    {
      question: 'priorityQuestion',
      prefix: 'prio_',
      items: PRIORITIES,
      value: localPrio,
      set: onSetPrio,
      spacing: 'mb-9',
    },
  ];

  return (
    <PageWrap topRef={topRef} title={t('platformTitle')} sub="" step={4} total={6} onBack={onBack}>
      {groups.map((group) => (
        <div key={group.question} className={group.spacing}>
          <div className={`mb-3 text-[13px] font-semibold ${MUTED}`}>{t(group.question)}</div>
          <div className="grid grid-cols-2 gap-2">
            {group.items.map((item) => {
              const sel = group.value === item.id;
              return (
                <OptionCard key={item.id} selected={sel} onClick={() => group.set(item.id)}>
                  <SelectMark shape="circle" selected={sel}>
                    <DotIcon />
                  </SelectMark>
                  <div>
                    <div className="flex items-center gap-1.5 text-[13px] font-semibold">
                      <WizardIcon name={item.icon} size={16} />
                      <span>{t(group.prefix + item.id)}</span>
                    </div>
                    <div className={`text-[11px] ${MUTED}`}>
                      {t(group.prefix + item.id + '_desc')}
                    </div>
                  </div>
                </OptionCard>
              );
            })}
          </div>
        </div>
      ))}

      <div className="flex justify-between">
        <Button variant="outline" onClickAction={onBack}>
          {t('back')}
        </Button>
        <Button variant="primary" onClickAction={onGenerate} disabled={!canGo}>
          {t('proposeWithAi')}
        </Button>
      </div>
    </PageWrap>
  );
}
