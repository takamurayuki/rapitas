'use client';
/**
 * AutoRunCiStateChips
 *
 * Chips on the auto-run strip for the CI-wait flow (task 1554): tasks whose PR
 * waits for CI (their slot was handed to other tasks) and tasks paused so a
 * red-CI repair runs first. Glyphs match the task-card badge (ICON_POLICY:
 * CircleDashed = CI 待ち, OctagonPause = CI 修正のための中断).
 * Renders nothing when no task is in either state.
 */
import Link from 'next/link';
import { CircleDashed, OctagonPause } from 'lucide-react';
import { useTranslations } from 'next-intl';
import type { ActiveTask } from '@/hooks/workflow/useThemeAutoRun';

interface Props {
  tasks: ActiveTask[] | undefined;
}

const KINDS = [
  {
    state: 'awaiting_ci',
    testId: 'auto-run-ci-awaiting',
    label: 'progress.ciAwaiting',
    title: 'progress.ciAwaitingTitle',
    Icon: CircleDashed,
    color: 'text-sky-700 dark:text-sky-300',
  },
  {
    state: 'preempted_for_ci_repair',
    testId: 'auto-run-ci-preempted',
    label: 'progress.ciPreempted',
    title: 'progress.ciPreemptedTitle',
    Icon: OctagonPause,
    color: 'text-amber-700 dark:text-amber-300',
  },
] as const;

/**
 * @param props.tasks - Theme tasks from the auto-run response / テーマのタスク
 * @returns The chips, or null / チップ（無ければ null）
 */
export function AutoRunCiStateChips({ tasks }: Props) {
  const t = useTranslations('autoRun');
  const groups = KINDS.map((k) => ({
    ...k,
    items: (tasks ?? []).filter((a) => a.ciState === k.state),
  })).filter((g) => g.items.length > 0);
  if (groups.length === 0) return null;
  return (
    <>
      {groups.map(({ state, testId, label, title, Icon, color, items }) => (
        <span
          key={state}
          data-testid={testId}
          title={t(title)}
          className={`inline-flex items-center gap-1 text-xs whitespace-nowrap ${color}`}
        >
          <Icon className="h-3.5 w-3.5" aria-hidden="true" />
          <span className="font-medium">{t(label)}</span>
          {items.map((a) => (
            <Link
              key={a.id}
              href={`/tasks/${a.id}?showHeader=true`}
              title={a.title}
              aria-label={`#${a.id} ${a.title}`}
              className="text-indigo-600 hover:underline dark:text-indigo-400"
            >
              #{a.id}
            </Link>
          ))}
        </span>
      ))}
    </>
  );
}
