'use client';
/**
 * TaskCardNextUpWaitBadge
 *
 * The 「次に着手」 badge with the reason the picked task has not started: what
 * it waits for, which tasks it waits on, for how long, and 「要対応」 when
 * waiting will not resolve it. Only renders; the reason is server-computed
 * (next-up-wait-reason.ts).
 */
import { CircleArrowRight } from 'lucide-react';
import { useTranslations } from 'next-intl';
import type { NextUpWaitReason } from '@/types/task-auto-run.types';
import {
  postVerifyLabelKey,
  postVerifyTooltipKey,
  type PostVerifyState,
} from '@/types/verify-delivery';
import { useElapsedTime } from '@/hooks/common/useElapsedTime';

interface TaskCardNextUpWaitBadgeProps {
  /** Server-computed reason; null when the server could not tell. */
  reason: NextUpWaitReason | null;
  /** The post-verify state; its words replace the reason's. */
  stage?: PostVerifyState;
}

const UNKNOWN: NextUpWaitReason = {
  kind: 'unknown',
  blockingTaskIds: [],
  since: null,
  needsAction: false,
};

/**
 * Renders 「次に着手」 with the wait reason, the tasks waited on, the elapsed
 * wait and a 「要対応」 marker when a person should step in.
 *
 * @param reason - Why the pick has not started, or null. / 待ちの理由
 * @param stage - Post-verify state, when there is one. / 検証後の状態
 */
export default function TaskCardNextUpWaitBadge({ reason, stage }: TaskCardNextUpWaitBadgeProps) {
  const t = useTranslations('task');
  const tAutoRun = useTranslations('autoRun');
  // NOTE: a pick without a reason used to show a bare 「次に着手」, which hid a
  // stuck wait on 2026-12-06; say 「理由不明」 instead of looking normal.
  const r = reason ?? UNKNOWN;
  const elapsed = useElapsedTime(r.since, r.since != null);
  // NOTE: In a restart wait the listed tasks are what the restart waits for, not
  // a dependency of this task; 「#1707 の終了待ち」 read as one on 2026-12-08.
  const blockedBy =
    !stage && r.blockingTaskIds.length > 0
      ? t(
          r.kind === 'restart_wait'
            ? 'taskCard.nextUpWait.restartBlockedBy'
            : 'taskCard.nextUpWait.blockedBy',
          { ids: r.blockingTaskIds.map((id) => `#${id}`).join(', ') },
        )
      : null;
  // The same words as the workflow header uses for the two halves of this work.
  const textKey =
    r.kind === 'post_save' && r.reviewStage === 'pending' ? 'post_save_review' : r.kind;
  const title = [
    stage ? tAutoRun(postVerifyTooltipKey(stage)) : t(`taskCard.nextUpWait.tooltip.${textKey}`),
    r.needsAction
      ? t('taskCard.nextUpWait.needsActionTooltip')
      : t('taskCard.nextUpWait.waitIsFine'),
  ].join('\n');
  const tone = r.needsAction
    ? 'border-amber-400 dark:border-amber-500 text-amber-700 dark:text-amber-300'
    : 'border-zinc-300 dark:border-zinc-600 text-zinc-600 dark:text-zinc-300';

  return (
    <span
      data-testid="next-up-wait-badge"
      data-needs-action={r.needsAction ? 'true' : 'false'}
      className={`inline-flex min-w-0 items-center gap-1 rounded-full border px-1.5 py-0.5 ${tone}`}
      title={title}
    >
      <CircleArrowRight className="w-3 h-3 shrink-0" aria-hidden="true" />
      <span className="shrink-0 font-medium">{t('taskCard.autoRunNextUp')}</span>
      <span className="shrink-0">
        · {stage ? tAutoRun(postVerifyLabelKey(stage)) : t(`taskCard.nextUpWait.label.${textKey}`)}
      </span>
      {blockedBy && <span className="truncate">({blockedBy})</span>}
      {elapsed && <span className="shrink-0">{elapsed}</span>}
      {r.needsAction && (
        <span className="shrink-0 rounded bg-amber-100 dark:bg-amber-900/40 px-1 font-medium">
          {t('taskCard.nextUpWait.needsAction')}
        </span>
      )}
    </span>
  );
}
