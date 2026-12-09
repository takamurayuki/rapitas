'use client';

/**
 * VerifyStageNotice
 *
 * Says a diff review failed, or which post-verify stage was cut off. Display
 * only: the backend decides whether there is a stop. A stop in a later stage is
 * not worded here; the blocked badge and its tooltip carry it.
 */
import { TriangleAlert } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { isVerifyStage } from '@/types/verify-stage.types';
import type { VerifyStopState } from './viewer/verify-review';

/**
 * @param stop - The stop from the backend, or null / backendが返した停止
 * @param className - Extra layout classes / 追加の配置クラス
 */
export default function VerifyStageNotice({
  stop,
  className = '',
}: {
  stop: VerifyStopState | null | undefined;
  className?: string;
}) {
  const t = useTranslations('autoRun');
  if (!stop) return null;
  const diffReview = stop.stage === 'diff_review' && stop.result !== 'interrupted';
  // NOTE: 「develop の取り込みで停止しました: …」 ran past its frame and repeated what
  // the blocked badge says, so a later stage's stop shows nothing (user request, 2026-12-09).
  if (!diffReview && stop.result !== 'interrupted') return null;
  // The response is not checked at runtime: an unlisted name builds no key.
  const stage = t(
    isVerifyStage(stop.stage) ? `verifyStop.stage.${stop.stage}` : 'verifyStop.unknownStage',
  );
  // NOTE: A diff-review stop's reason is only 「差分レビューがこの検証を止めました」,
  // which repeats the stage name; the findings are in the execution log
  // (user request, 2026-12-09).
  const text = diffReview
    ? t('verifyStop.diffReviewFailed')
    : t('verifyStop.interrupted', { stage });
  return (
    <p
      data-testid="verify-stage-notice"
      role="status"
      className={`flex items-start gap-1.5 text-xs text-amber-700 dark:text-amber-300 ${className}`}
    >
      <TriangleAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
      <span className="break-words">{text}</span>
    </p>
  );
}
