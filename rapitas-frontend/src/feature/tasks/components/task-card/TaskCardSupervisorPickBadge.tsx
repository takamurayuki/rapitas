'use client';

/**
 * TaskCardSupervisorPickBadge
 *
 * Names a task the supervisor picked to run first, so the pick is not read as an
 * anonymous label count. Not responsible for the selection order (backend
 * `supervisor-pick.ts`).
 */

import { UserCheck } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { isSupervisorPick } from '@/utils/labels';

/**
 * Badge for a task carrying the supervisor pick; renders nothing otherwise.
 *
 * @param props.labels - Task.labels as stored (JSON string or array). / 保存されたラベル
 */
export default function TaskCardSupervisorPickBadge({ labels }: { labels: unknown }) {
  const t = useTranslations('task');
  if (!isSupervisorPick(labels)) return null;
  return (
    <span
      data-testid="supervisor-pick-badge"
      // Same size as the running badge beside it in the meta row (text-xs, 12px icon).
      className="inline-flex items-center gap-1 shrink-0 rounded-full border border-violet-300 px-1.5 py-0.5 font-medium text-violet-700 dark:border-violet-600 dark:text-violet-300"
      title={t('taskCard.supervisorPickTooltip')}
    >
      <UserCheck className="w-3 h-3" aria-hidden="true" />
      {t('taskCard.supervisorPickLabel')}
    </span>
  );
}
