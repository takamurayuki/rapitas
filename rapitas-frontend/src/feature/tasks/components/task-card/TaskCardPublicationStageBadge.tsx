'use client';
/**
 * TaskCardPublicationStageBadge
 *
 * 「完了前の検査中（段階）」 for a task whose verified work is being delivered
 * and that auto-run has not picked (manual run, paused theme). Only renders.
 */
import { useTranslations } from 'next-intl';
import type { CardStage } from '@/types/verify-stage.types';

/**
 * @param stage - The step running right now. / 実行中の段階
 */
export default function TaskCardPublicationStageBadge({ stage }: { stage: CardStage }) {
  const t = useTranslations('task');
  return (
    <span
      className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-blue-300 dark:border-blue-600 px-1.5 py-0.5 text-blue-600 dark:text-blue-400"
      title={t('taskCard.publicationStage.tooltip')}
    >
      <span className="h-1.5 w-1.5 rounded-full bg-blue-500 dark:bg-blue-400" aria-hidden="true" />
      {t(`taskCard.publicationStage.${stage}`)}
    </span>
  );
}
