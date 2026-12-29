'use client';
/**
 * TaskCardPublicationStageBadge
 *
 * One coarse word for what a task does after its diff review passed (PR being
 * prepared, CI wait, PR made...), read from the verify-delivery table. Only
 * renders. A working dot shows only for the states that are still running; a
 * stopped merge is neutral with its own icon.
 */
import { CircleAlert } from 'lucide-react';
import { useTranslations } from 'next-intl';
import {
  MERGE_STOPPED_TONE,
  POST_VERIFY_TABLE,
  postVerifyLabelKey,
  postVerifyTooltipKey,
  type PostVerifyState,
} from '@/types/verify-delivery';

/**
 * @param state - The post-verify state to word. / 検証後の状態
 * @param label - Replaces the state's word and tooltip, keeping its look. / 語の差し替え
 */
export default function TaskCardPublicationStageBadge({
  state,
  label,
}: {
  state: PostVerifyState;
  label?: string;
}) {
  const t = useTranslations('autoRun');
  const running = POST_VERIFY_TABLE[state].running;
  const stopped = state === 'auto_merge_stopped';
  return (
    <span
      data-testid="post-verify-badge"
      className={`inline-flex shrink-0 items-center gap-1.5 rounded-full border px-1.5 py-0.5 ${
        stopped
          ? MERGE_STOPPED_TONE.outline
          : 'border-blue-300 dark:border-blue-600 text-blue-600 dark:text-blue-400'
      }`}
      title={label ?? t(postVerifyTooltipKey(state))}
    >
      {stopped && <CircleAlert className="h-3 w-3 shrink-0" aria-hidden="true" />}
      {running && (
        <span
          className="h-1.5 w-1.5 rounded-full bg-blue-500 dark:bg-blue-400"
          aria-hidden="true"
        />
      )}
      {label ?? t(postVerifyLabelKey(state))}
    </span>
  );
}
