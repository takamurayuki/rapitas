'use client';

/**
 * VerifyStageNotice
 *
 * Says which post-verify stage was cut off midway. Display only: the backend
 * decides whether there is a stop. A stage that stopped, held or failed (a failed
 * diff review included) is not worded here; the badges and the log carry it.
 */
import { TriangleAlert } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { isVerifyStage } from '@/types/verify-stage.types';
import type { VerifyStopState } from './viewer/verify-review';

/**
 * Words a post-verify stage that was cut off midway.
 *
 * @param stop - The stop from the backend, or null / backendが返した停止
 * @returns The sentence, or null when there is nothing to word / 文、または null
 */
export function useVerifyStopText(stop: VerifyStopState | null | undefined): string | null {
  const t = useTranslations('autoRun');
  if (!stop) return null;
  // NOTE: Only a stage cut off midway is worded. 「develop の取り込みで停止しました: …」 ran
  // past its frame and repeated the blocked badge (user request, 2026-12-09), and
  // 「差分レビュー失敗」 stayed on the card after the bounce it described; the rework
  // count and the execution log carry a failed review (user request, 2026-12-16).
  if (stop.result !== 'interrupted') return null;
  // The response is not checked at runtime: an unlisted name builds no key.
  const stage = t(
    isVerifyStage(stop.stage) ? `verifyStop.stage.${stop.stage}` : 'verifyStop.unknownStage',
  );
  return t('verifyStop.interrupted', { stage });
}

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
  const text = useVerifyStopText(stop);
  if (text === null) return null;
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
