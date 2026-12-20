'use client';
// page-wrap

import React from 'react';
import { Button } from '@/components/ui/button/Button';
import { MUTED, PAGE } from './wizard-ui';

interface PageWrapProps {
  topRef: React.RefObject<HTMLDivElement | null>;
  /** Step title text / ステップのタイトルテキスト */
  title: string;
  /** Optional subtitle rendered below the title / タイトルの下に表示する任意のサブタイトル */
  sub?: string;
  /** Current step number (1-based) / 現在のステップ番号（1始まり） */
  step: number;
  /** Total number of steps / ステップの総数 */
  total: number;
  /** Callback for the back button; back button is hidden when omitted / 戻るボタンのコールバック。省略時は非表示 */
  onBack?: () => void;
  /** Callback for the next button; entire nav footer is hidden when omitted / 次へボタンのコールバック。省略時はナビフッターを非表示 */
  onNext?: () => void;
  nextLabel?: string;
  backLabel?: string;
  /** Whether the next button is enabled / 次へボタンの有効状態 */
  canNext?: boolean;
  children: React.ReactNode;
}

/**
 * Layout wrapper for step-based wizard phases.
 *
 * @param props - PageWrapProps / PageWrapProps参照
 */
export function PageWrap({
  topRef,
  title,
  sub,
  step,
  total,
  onBack,
  onNext,
  nextLabel,
  backLabel,
  canNext = true,
  children,
}: PageWrapProps) {
  return (
    <div className={`${PAGE} px-5 py-10`}>
      <div className="mx-auto max-w-[680px]" ref={topRef}>
        {/* Step indicator — simple segmented bar; one filled segment per
            completed/current step. Intentionally plain (no mono font, no
            percentage) to feel intuitive rather than machine-generated. */}
        <div className="mb-8">
          <div className="mb-2.5 flex gap-1.5">
            {Array.from({ length: total }, (_, i) => (
              <div
                key={i}
                className={`h-1.5 flex-1 rounded-full transition-colors ${
                  i < step ? 'bg-indigo-600 dark:bg-indigo-500' : 'bg-zinc-200 dark:bg-zinc-700'
                }`}
              />
            ))}
          </div>
          <div className={`text-[13px] font-semibold ${MUTED}`}>
            {step} / {total}
          </div>
        </div>

        {/* Title */}
        <h2 className={`whitespace-pre-line text-2xl font-semibold ${sub ? 'mb-1.5' : 'mb-7'}`}>
          {title}
        </h2>
        {sub && <p className={`mb-6 text-xs ${MUTED}`}>{sub}</p>}

        {children}

        {/* Nav — only rendered when onNext is provided */}
        {onNext && (
          <div className="flex items-center justify-between">
            {onBack ? (
              <Button variant="outline" onClickAction={onBack}>
                {backLabel || '← Back'}
              </Button>
            ) : (
              <span />
            )}
            <Button variant="primary" onClickAction={onNext} disabled={!canNext}>
              {nextLabel || 'Next →'}
            </Button>
          </div>
        )}
      </div>
    </div>
  );
}
