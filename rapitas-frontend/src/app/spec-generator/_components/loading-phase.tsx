'use client';
// loading-phase

import React from 'react';
import { Loader2 } from 'lucide-react';
import { MUTED, PAGE } from './wizard-ui';

interface LoadingPhaseProps {
  topRef: React.RefObject<HTMLDivElement | null>;
  /** Translation function from use-wizard / use-wizardからの翻訳関数 */
  t: (key: string) => string;
  /** Controls which loading variant is displayed / 表示するローディングバリアントを制御する */
  variant: 'proposing' | 'generating';
}

/**
 * Full-screen spinner with phase-appropriate messaging.
 *
 * @param topRef - scroll anchor ref / スクロールアンカーref
 * @param t - translation function / 翻訳関数
 * @param variant - 'proposing' shows simple description; 'generating' shows step list / バリアント
 */
export function LoadingPhase({ topRef, t, variant }: LoadingPhaseProps) {
  return (
    <div className={`${PAGE} flex items-center justify-center px-5 py-8`}>
      <div className="text-center" ref={topRef}>
        <Loader2 className="mx-auto mb-7 h-10 w-10 animate-spin text-indigo-600 dark:text-indigo-400" />
        <h2 className="mb-3 text-xl font-semibold">
          {variant === 'proposing' ? t('proposingTitle') : t('generatingTitle')}
        </h2>

        {variant === 'proposing' && (
          <p className={`whitespace-pre-line text-[13px] leading-loose ${MUTED}`}>
            {t('proposingDescription')}
          </p>
        )}

        {variant === 'generating' && (
          <div className="mt-7 flex flex-col gap-2.5 text-left">
            {[
              t('generatingStep1'),
              t('generatingStep2'),
              t('generatingStep3'),
              t('generatingStep4'),
              t('generatingStep5'),
            ].map((step) => (
              <div key={step} className="flex items-center gap-2.5">
                <div className="h-1.5 w-1.5 shrink-0 rounded-full bg-indigo-600 dark:bg-indigo-400" />
                <span className={`text-xs ${MUTED}`}>{step}</span>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
