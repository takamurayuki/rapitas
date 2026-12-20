'use client';
// intro-phase

import React from 'react';
import { FileCog } from 'lucide-react';
import { Button } from '@/components/ui/button/Button';
import { Textarea } from '@/components/ui/textarea';
import { MUTED, PAGE, SURFACE } from './wizard-ui';

interface IntroPhaseProps {
  topRef: React.RefObject<HTMLDivElement | null>;
  /** Translation function from use-wizard / use-wizardからの翻訳関数 */
  t: (key: string) => string;
  /** Advances the wizard to the genre selection phase / ウィザードをジャンル選択フェーズへ進める */
  onStart: () => void;
  /** The user's own words about what they want to build. / 題材 */
  concept: string;
  onSetConcept: (v: string) => void;
  /** Starts with concept-derived options. / 題材から選択肢を提案して開始 */
  onStartWithConcept: () => void;
}

/**
 * First screen of the spec generator: page heading, concept input panel and a side summary.
 *
 * @param topRef - ref used to scroll the page to the top on phase change / フェーズ変更時にスクロールするref
 * @param t - translation function / 翻訳関数
 * @param onStart - callback to begin the wizard / ウィザード開始コールバック
 */
export function IntroPhase({
  topRef,
  t,
  onStart,
  concept,
  onSetConcept,
  onStartWithConcept,
}: IntroPhaseProps) {
  const hasConcept = concept.trim().length > 0;
  return (
    <div className={PAGE}>
      <div className="mx-auto max-w-[960px] px-6 py-8" ref={topRef}>
        <header className="mb-6 flex items-start gap-3">
          <FileCog aria-hidden="true" className={`mt-1 h-6 w-6 shrink-0 ${MUTED}`} />
          <div>
            <h1 className="text-2xl font-semibold">{t('wizardLabel')}</h1>
            <p className={`text-sm ${MUTED}`}>{t('heroSubtitle')}</p>
          </div>
        </header>

        <div className="flex flex-wrap items-start gap-6">
          {/* NOTE: the concept is optional on purpose. Written, it becomes the source of the
              option cards, which is what lifts the fixed-catalog ceiling
              (reported 2026-10-12). Left blank, the wizard behaves exactly as
              before, so the easy path is never taken away. */}
          <section className={`flex-[3_1_420px] p-5 ${SURFACE}`}>
            <label htmlFor="wizard-concept" className="mb-2 block text-sm font-semibold">
              作りたいもの・解決したい課題（任意）
            </label>
            <Textarea
              id="wizard-concept"
              value={concept}
              onChange={(e) => onSetConcept(e.target.value)}
              rows={7}
              placeholder={'例: 会議の録音から、次に誰が何をするかだけを抜き出して本人に配りたい'}
              className="resize-y leading-relaxed"
            />
            <p className={`mt-2 text-xs leading-relaxed ${MUTED}`}>
              ここに書くと、この内容に合わせた選択肢を提案します。
              空欄のままでも始められます（定番の選択肢を表示）。
            </p>
            <div className="mt-4 flex flex-wrap justify-end gap-2 border-t border-zinc-200 pt-4 dark:border-zinc-800">
              {/* NOTE: `!` restores the pointer events Button drops when disabled,
                  otherwise the title explaining why never shows. */}
              <Button
                variant="primary"
                onClickAction={onStartWithConcept}
                disabled={!hasConcept}
                title={hasConcept ? undefined : '上の欄に書くと提案できます'}
                className="disabled:pointer-events-auto!"
              >
                選択肢を提案してもらう
              </Button>
              <Button variant="outline" onClickAction={onStart}>
                定番から選ぶ
              </Button>
            </div>
          </section>

          <aside className="flex-[2_1_260px] border-t border-zinc-200 pt-4 dark:border-zinc-800">
            <p className={`mb-3 text-sm leading-relaxed ${MUTED}`}>
              {/* A source newline would render as a stray space between Japanese characters. */}
              {t('heroDescription').replace(/([^\x20-\x7e])\n/g, '$1')}
              <strong className="font-semibold text-foreground">{t('heroHighlight')}</strong>
              <br />
              {t('heroPerfect')}{' '}
              <strong className="font-semibold text-foreground">{t('heroDocSet')}</strong>{' '}
              {t('heroSuffix')}
            </p>
            <ul className="text-sm font-medium">
              {[t('tagDeepDive'), t('tagAiPropose'), t('tagAutoTech'), t('tagBehavior')].map(
                (tag) => (
                  <li key={tag} className="border-t border-zinc-200 py-2 dark:border-zinc-800">
                    {tag}
                  </li>
                ),
              )}
            </ul>
          </aside>
        </div>
      </div>
    </div>
  );
}
