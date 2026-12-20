'use client';
// review-phase

import React from 'react';
import type { ReviewQuestion, ReviewSpecResult } from '../_types/types';
import { Button } from '@/components/ui/button/Button';
import { Input } from '@/components/ui/input';
import { PageWrap } from './page-wrap';
import { MUTED, chipClass } from './wizard-ui';

interface ReviewPhaseProps {
  topRef: React.RefObject<HTMLDivElement | null>;
  /** Translation function from use-wizard / use-wizardからの翻訳関数 */
  t: (key: string) => string;
  review: ReviewSpecResult | null;
  /** Answer text per question id. / 質問IDごとの回答 */
  answers: Record<string, string>;
  onSetAnswer: (id: string, value: string) => void;
  /** Regenerates the documents with the answers. / 回答を反映して再生成する */
  onRegenerate: () => void;
  /** Accepts the documents as they are. / 現状のまま次へ進む */
  onAccept: () => void;
  /** Rounds already shown, 1-based for display. / 表示中のラウンド(1始まり) */
  round?: number;
  /** Cap on rounds, so the user can see this ends. / ラウンド上限 */
  maxRounds?: number;
}

const SEVERITY_CLASS: Record<string, string> = {
  error: 'text-red-600 dark:text-red-400',
  warning: 'text-amber-600 dark:text-amber-400',
};

/** One question with its impact and quick-pick options. */
function QuestionRow({
  q,
  value,
  onSet,
  t,
}: {
  q: ReviewQuestion;
  value: string;
  onSet: (v: string) => void;
  t: (key: string) => string;
}) {
  return (
    <div className="flex flex-col gap-2 rounded-lg border border-zinc-200 p-3.5 dark:border-zinc-800">
      <div className="text-sm font-semibold">{q.question}</div>
      {q.impact && <div className={`text-xs leading-relaxed ${MUTED}`}>{q.impact}</div>}
      {q.options.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {q.options.map((opt) => (
            <button
              key={opt}
              type="button"
              className={`px-2.5 py-1.5 text-xs ${chipClass(value === opt)}`}
              onClick={() => onSet(opt)}
            >
              {opt}
            </button>
          ))}
        </div>
      )}
      <Input
        id={`review-${q.id}`}
        type="text"
        value={value}
        onChange={(e) => onSet(e.target.value)}
        placeholder={t('reviewAnswerHint')}
        aria-label={q.question}
      />
    </div>
  );
}

/**
 * Shows what the generated specification still leaves open, and lets the user
 * answer it before any code is written.
 *
 * Two independent halves: mechanical findings from the backend checker (is
 * every feature verifiable and traceable, are the unknowns recorded) and
 * judgement questions from the model (which figures it decided on its own
 * authority). Either half can be empty — a thin review is still better than the
 * previous behaviour, where the first chance to notice a gap was an
 * implementation task bouncing.
 *
 * @param props - ReviewPhaseProps / ReviewPhaseProps参照
 */
export function ReviewPhase({
  topRef,
  t,
  review,
  answers,
  onSetAnswer,
  onRegenerate,
  onAccept,
  round = 1,
  maxRounds,
}: ReviewPhaseProps) {
  const findings = review?.findings ?? [];
  const questions = review?.questions ?? [];
  const answered = questions.filter((q) => (answers[q.id] ?? '').trim()).length;
  const clean = findings.length === 0 && questions.length === 0;
  // Shown because the first version looped: the user could not tell whether
  // answering was making progress (reported 2026-10-12).
  const isLastRound = maxRounds !== undefined && round >= maxRounds;

  return (
    <PageWrap topRef={topRef} title={t('reviewTitle')} sub={t('reviewSubtitle')} step={6} total={6}>
      <div className="mx-auto max-w-[760px]">
        {clean && <p className="text-sm leading-relaxed">{t('reviewNoFindings')}</p>}

        {findings.length > 0 && (
          <>
            <h3 className="mb-2.5 mt-1 text-[15px] font-semibold">{t('reviewFindingsHeading')}</h3>
            <ul className="mb-6 flex flex-col gap-1.5">
              {findings.map((f, i) => (
                <li key={`${f.code}-${i}`} className="flex gap-2 text-[13px] leading-relaxed">
                  <span className={`font-semibold ${SEVERITY_CLASS[f.severity] ?? ''}`}>
                    {f.severity === 'error' ? '●' : '○'}
                  </span>
                  <span>{f.message}</span>
                </li>
              ))}
            </ul>
          </>
        )}

        {questions.length > 0 && (
          <>
            <h3 className="mb-2.5 mt-1 text-[15px] font-semibold">{t('reviewQuestionsHeading')}</h3>
            <div className="flex flex-col gap-3">
              {questions.map((q) => (
                <QuestionRow
                  key={q.id}
                  q={q}
                  value={answers[q.id] ?? ''}
                  onSet={(v) => onSetAnswer(q.id, v)}
                  t={t}
                />
              ))}
            </div>
            <p className={`mt-3 text-xs leading-relaxed ${MUTED}`}>
              {(t as (k: string, v?: Record<string, unknown>) => string)('reviewProgress', {
                answered,
                total: questions.length,
              })}
            </p>
          </>
        )}

        {review?.degradedReason && (
          <p className={`mt-3.5 text-xs ${MUTED}`}>{review.degradedReason}</p>
        )}

        {maxRounds !== undefined && (
          <p className={`mt-3.5 text-xs leading-relaxed ${MUTED}`}>
            {`壁打ち ${round} / ${maxRounds} 回目。`}
            {isLastRound
              ? '次の再生成で、質問が残っていても結果へ進みます。'
              : '回答は次のラウンドに引き継がれます。いつでも「このまま進む」で結果へ移れます。'}
          </p>
        )}

        <div className="mt-6 flex flex-wrap gap-2.5">
          <Button
            variant="primary"
            onClickAction={onRegenerate}
            disabled={answered === 0}
            title={answered === 0 ? t('reviewRegenerateDisabled') : undefined}
            className="disabled:pointer-events-auto!"
          >
            {t('reviewRegenerate')}
          </Button>
          <Button variant="outline" onClickAction={onAccept}>
            {t('reviewAccept')}
          </Button>
        </div>
      </div>
    </PageWrap>
  );
}
