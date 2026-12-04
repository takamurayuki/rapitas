'use client';
/**
 * AutoRunAwaitingApproval
 *
 * The progress strip's 「承認待ち」 group: tasks whose plan waits for a human
 * without holding a slot, each linking to its detail page. Not responsible for
 * approving or rejecting a plan.
 */
import Link from 'next/link';
import { Hourglass } from 'lucide-react';
import { useTranslations } from 'next-intl';
import type { AwaitingApprovalEntry } from '@/hooks/workflow/useThemeAutoRun';

/** Tasks shown by id; the rest fold into 「…」 so a long wait keeps the strip short. */
const MAX_SHOWN = 3;

const CAUSES = [
  'plan_growth_hold',
  'plan_forbidden_change_hold',
  'manual_plan_rejected',
  'manual_approval',
];

/**
 * List the tasks waiting for a plan approval.
 *
 * @param props.entries - Tasks waiting for approval / 承認待ちのタスク
 * @returns The group, or null when none waits / 一覧（0件なら null）
 */
export function AutoRunAwaitingApproval({ entries }: { entries: AwaitingApprovalEntry[] }) {
  const t = useTranslations('autoRun');
  if (entries.length === 0) return null;
  const shown = entries.slice(0, MAX_SHOWN);
  const folded = entries.slice(MAX_SHOWN);
  const why = (entry: AwaitingApprovalEntry) => {
    const cause = CAUSES.includes(entry.cause) ? entry.cause : 'manual_approval';
    const text = t(`approvalWait.cause.${cause}` as never);
    return entry.detail ? `${text}: ${entry.detail}` : text;
  };
  return (
    <span
      data-testid="auto-run-awaiting-approval"
      className="inline-flex items-center gap-1.5 text-xs whitespace-nowrap text-zinc-600 dark:text-zinc-300"
    >
      {/* Hourglass = 承認待ち (ICON_POLICY). */}
      <Hourglass className="h-3.5 w-3.5" aria-hidden="true" />
      <span className="font-medium whitespace-nowrap">{t('approvalWait.label')}</span>
      {shown.map((entry) => (
        <Link
          key={entry.taskId}
          href={`/tasks/${entry.taskId}?showHeader=true`}
          title={`${entry.title} — ${why(entry)}`}
          aria-label={`#${entry.taskId} ${entry.title}`}
          className="text-indigo-600 hover:underline dark:text-indigo-400"
        >
          #{entry.taskId}
        </Link>
      ))}
      {folded.length > 0 && (
        <span
          data-testid="auto-run-awaiting-approval-more"
          title={folded.map((e) => `#${e.taskId} ${e.title}`).join('\n')}
          aria-label={t('approvalWait.more', { count: folded.length })}
          className="cursor-default text-zinc-500 dark:text-zinc-400"
        >
          …
        </span>
      )}
    </span>
  );
}
