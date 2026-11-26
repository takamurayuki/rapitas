'use client';
/**
 * TaskCardAutoRunQueueBadge
 *
 * Static badge distinguishing two "not yet running" states that previously
 * looked identical to a plain todo card: auto-run has picked this task but
 * hasn't dispatched an agent yet (task.autoRunCurrent — e.g. an overlap-guard
 * hold still open), vs. eligible and simply waiting behind other tasks
 * (task.autoRunQueued). Renders nothing while an agent is actually
 * executing — the existing running badge/spin-border already covers that,
 * and this badge must never duplicate it.
 * Task 1554 adds two states shown before 次に着手: CI 待ち (the PR waits for CI
 * and the slot was released) and CI 修正のため中断中 (yielding to a red-CI repair;
 * shown even while the agent finishes its current phase).
 */
import { Layers3, CircleArrowRight, CircleDashed, OctagonPause } from 'lucide-react';
import { useTranslations } from 'next-intl';
import type { Task } from '@/types';
import { useElapsedTime } from '@/hooks/common/useElapsedTime';

interface TaskCardAutoRunQueueBadgeProps {
  task: Task;
  /** True while an agent is actually executing this task right now. */
  isExecuting: boolean;
}

/**
 * Renders the "next up" or "queued" auto-run badge for a task card, or
 * nothing when neither applies.
 *
 * @param task - Task carrying autoRunCurrent/autoRunQueued (server-computed). / 対象タスク
 * @param isExecuting - Whether an agent is currently running on this task. / 実行中か
 */
export default function TaskCardAutoRunQueueBadge({
  task,
  isExecuting,
}: TaskCardAutoRunQueueBadgeProps) {
  const t = useTranslations('task');
  // NOTE: A current pick that only waits for another task to free the global
  // slot is "waiting its turn", not "about to start" — showing 次に着手 for
  // 30〜65 minutes made it look stuck (2026-11-25).
  const waitingForSlot = Boolean(task.autoRunCurrent && task.autoRunWaitingForSlot);
  const nextUpActive = Boolean(task.autoRunCurrent) && !isExecuting && !waitingForSlot;
  // task.updatedAt approximates "since the last real progress" — the same
  // timestamp this session's supervisor kept checking by hand to tell a
  // stuck overlap-guard hold apart from normal dispatch latency.
  const waitingElapsed = useElapsedTime(nextUpActive ? task.updatedAt : null, nextUpActive);

  if (task.autoRunPreemptedForCiRepair) {
    return (
      <span
        data-testid="auto-run-badge-preempted-ci-repair"
        className="inline-flex items-center gap-1 shrink-0 rounded-full border border-amber-300 dark:border-amber-700 px-1.5 py-0.5 font-medium text-amber-700 dark:text-amber-300"
        title={t('taskCard.autoRunPreemptedForCiRepairTooltip')}
      >
        <OctagonPause className="w-3 h-3" aria-hidden="true" />
        {t('taskCard.autoRunPreemptedForCiRepair')}
      </span>
    );
  }

  if (isExecuting) return null;

  if (task.autoRunAwaitingCi) {
    return (
      <span
        data-testid="auto-run-badge-awaiting-ci"
        className="inline-flex items-center gap-1 shrink-0 rounded-full border border-sky-200 dark:border-sky-800 px-1.5 py-0.5 text-sky-700 dark:text-sky-300"
        title={t('taskCard.autoRunAwaitingCiTooltip')}
      >
        <CircleDashed className="w-3 h-3" aria-hidden="true" />
        {t('taskCard.autoRunAwaitingCi')}
      </span>
    );
  }

  if (waitingForSlot) {
    return (
      <span
        className="inline-flex items-center gap-1 shrink-0 rounded-full border border-zinc-200 dark:border-zinc-700 px-1.5 py-0.5 text-zinc-500 dark:text-zinc-400"
        title={t('taskCard.autoRunWaitingForSlotTooltip')}
      >
        <Layers3 className="w-3 h-3" aria-hidden="true" />
        {t('taskCard.autoRunQueued')}
      </span>
    );
  }

  if (task.autoRunCurrent) {
    return (
      <span
        className="inline-flex items-center gap-1 shrink-0 rounded-full border border-zinc-300 dark:border-zinc-600 px-1.5 py-0.5 font-medium text-zinc-600 dark:text-zinc-300"
        data-testid="auto-run-badge-next-up"
        title={t('taskCard.autoRunNextUpTooltip')}
      >
        <CircleArrowRight className="w-3 h-3" aria-hidden="true" />
        {t('taskCard.autoRunNextUp')}
        {waitingElapsed && <span>{waitingElapsed}</span>}
      </span>
    );
  }

  if (task.autoRunQueued) {
    return (
      <span
        className="inline-flex items-center gap-1 shrink-0 rounded-full border border-zinc-200 dark:border-zinc-700 px-1.5 py-0.5 text-zinc-500 dark:text-zinc-400"
        title={t('taskCard.autoRunQueuedTooltip')}
      >
        <Layers3 className="w-3 h-3" aria-hidden="true" />
        {t('taskCard.autoRunQueued')}
      </span>
    );
  }

  return null;
}
