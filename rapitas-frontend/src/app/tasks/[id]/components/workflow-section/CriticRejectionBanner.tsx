'use client';
/**
 * CriticRejectionBanner
 *
 * One slim line telling that the phase critic rejected research.md / plan.md and
 * it is being regenerated, with a spinner. The reasons and severity live in
 * 品質ゲートの指摘履歴 (CriticHistorySection), so they are not repeated here.
 */
import { useTranslations } from 'next-intl';
import { Spinner } from '@/components/ui/spinner';
import type { CriticRejection } from '../../hooks/useCriticRejection';

/**
 * Show that the phase's artifact is being regenerated after a critic rejection.
 *
 * @param props.criticRejection - Active rejection / 表示する却下情報
 * @returns The notice line / お知らせの1行
 */
export default function CriticRejectionBanner({
  criticRejection,
}: {
  criticRejection: CriticRejection;
}) {
  const t = useTranslations('workflow');
  // NOTE: 2026-12-03 (asked) — the yellow block with the reasons took a full row and
  // repeated the quality-gate history; only the title and the animation stay.
  return (
    <div
      data-testid="critic-rejection-notice"
      className="flex items-center gap-2 px-4 pb-3 text-sm text-amber-700 dark:text-amber-300"
    >
      <Spinner size="sm" />
      <p>
        {t('taskWorkflowSection.criticRejection.title', {
          phase: t(`taskWorkflowSection.criticRejection.phase.${criticRejection.phase}`),
        })}
      </p>
    </div>
  );
}
