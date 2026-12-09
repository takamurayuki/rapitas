'use client';
/**
 * TaskCardPublicationStageBadge
 *
 * One coarse word for what a task does after its diff review passed (PR being
 * prepared, CI wait, PR made...), read from the verify-delivery table. Only
 * renders. A working dot shows only for the states that are still running.
 */
import { useTranslations } from 'next-intl';
import {
  POST_VERIFY_TABLE,
  postVerifyLabelKey,
  postVerifyTooltipKey,
  type PostVerifyState,
} from '@/types/verify-delivery';

/**
 * @param state - The post-verify state to word. / 検証後の状態
 */
export default function TaskCardPublicationStageBadge({ state }: { state: PostVerifyState }) {
  const t = useTranslations('autoRun');
  const running = POST_VERIFY_TABLE[state].running;
  return (
    <span
      data-testid="post-verify-badge"
      className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-blue-300 dark:border-blue-600 px-1.5 py-0.5 text-blue-600 dark:text-blue-400"
      title={t(postVerifyTooltipKey(state))}
    >
      {running && (
        <span
          className="h-1.5 w-1.5 rounded-full bg-blue-500 dark:bg-blue-400"
          aria-hidden="true"
        />
      )}
      {t(postVerifyLabelKey(state))}
    </span>
  );
}
