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
      className="inline-flex items-center gap-0.5 shrink-0 rounded-full border border-violet-300 px-1.5 py-0.5 text-[10px] font-medium text-violet-700 dark:border-violet-600 dark:text-violet-300"
      title={t('taskCard.supervisorPickTooltip')}
    >
      <UserCheck className="w-2.5 h-2.5" aria-hidden="true" />
      {t('taskCard.supervisorPickLabel')}
    </span>
  );
}
