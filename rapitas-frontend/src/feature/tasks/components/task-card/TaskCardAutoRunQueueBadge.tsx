'use client';
/**
 * TaskCardAutoRunQueueBadge
 *
 * Static badge distinguishing two "not yet running" states that previously
 * looked identical to a plain todo card: auto-run has picked this task but
 * hasn't dispatched an agent yet (task.autoRunCurrent — e.g. an overlap-guard
 * hold still open), vs. eligible and simply waiting behind other tasks
 * (task.autoRunQueued). A third state, waiting for CI (task.autoRunAwaitingCi),
 * takes precedence over both, and a CI repair hold (task.autoRunCiRepairHold)
 * over all of them. Verified work being delivered (task.publicationStage) comes
 * right after the repair hold. Renders nothing while an agent is actually
 * executing — the existing running badge/spin-border already covers that,
 * and this badge must never duplicate it.
 */
import { Layers3, ClockArrowUp, SquarePause } from 'lucide-react';
import { useTranslations } from 'next-intl';
import type { Task } from '@/types';
import { isCardStage } from '@/types/verify-stage.types';
import TaskCardPublicationStageBadge from './TaskCardPublicationStageBadge';
import TaskCardNextUpWaitBadge from './TaskCardNextUpWaitBadge';

interface TaskCardAutoRunQueueBadgeProps {
  task: Task;
  /** True while an agent is actually executing this task right now. */
  isExecuting: boolean;
}

/**
 * Renders the "held for a CI repair", "final checks", "awaiting CI", "next up"
 * or "queued" auto-run badge for a task card, or nothing when none applies.
 *
 * @param task - Task carrying autoRunCurrent/autoRunQueued (server-computed). / 対象タスク
 * @param isExecuting - Whether an agent is currently running on this task. / 実行中か
 */
export default function TaskCardAutoRunQueueBadge({
  task,
  isExecuting,
}: TaskCardAutoRunQueueBadgeProps) {
  const t = useTranslations('task');
  const tAutoRun = useTranslations('autoRun');
  const awaitingCi = Boolean(task.autoRunAwaitingCi);
  const repairHold = task.autoRunCiRepairHold;
  // NOTE: A current pick that only waits for another task to free the global
  // slot is "waiting its turn", not "about to start" — showing 次に着手 for
  // 30〜65 minutes made it look stuck (2026-11-25).
  const waitingForSlot = Boolean(task.autoRunCurrent && task.autoRunWaitingForSlot);

  if (isExecuting) return null;

  if (repairHold) {
    return (
      <span
        className="inline-flex min-w-0 items-center gap-1 rounded-full border border-zinc-300 dark:border-zinc-600 px-1.5 py-0.5 text-zinc-600 dark:text-zinc-300"
        title={tAutoRun('ciRepairHold.cardTooltip')}
      >
        <SquarePause className="w-3 h-3 shrink-0" aria-hidden="true" />
        {repairHold.repairTaskId == null
          ? tAutoRun('ciRepairHold.card')
          : tAutoRun('ciRepairHold.cardWithTask', { taskId: repairHold.repairTaskId })}
      </span>
    );
  }

  // Ahead of the CI wait: a resumed publication still has that shape.
  if (isCardStage(task.publicationStage)) {
    return task.autoRunCurrent ? (
      <TaskCardNextUpWaitBadge
        reason={task.autoRunWaitReason ?? null}
        stage={task.publicationStage}
      />
    ) : (
      <TaskCardPublicationStageBadge stage={task.publicationStage} />
    );
  }

  if (awaitingCi) {
    return (
      <span
        className="inline-flex items-center gap-1 shrink-0 rounded-full border border-zinc-200 dark:border-zinc-700 px-1.5 py-0.5 text-zinc-600 dark:text-zinc-300"
        title={tAutoRun('awaitingCi.cardTooltip')}
      >
        <ClockArrowUp className="w-3 h-3" aria-hidden="true" />
        {tAutoRun('awaitingCi.card')}
      </span>
    );
  }

  if (task.autoRunCurrent) {
    // NOTE: the old waiting-for-slot / bare 「次に着手」 branches are folded into
    // the reason badge, which also says what else the pick may wait for (2026-12-06).
    const reason =
      task.autoRunWaitReason ??
      (waitingForSlot
        ? { kind: 'slot_full' as const, blockingTaskIds: [], since: null, needsAction: false }
        : null);
    // NOTE: A task that waits for an answer or an approval already reads as waiting
    // (amber card, see useTaskCard); a 「次に着手」 badge beside it, often with
    // 「理由不明」, only added noise (user decision, 2026-12-08).
    const awaitingAnswer = task.workflowStatus === 'awaiting_question' && task.status !== 'done';
    if (awaitingAnswer || reason?.kind === 'awaiting_approval') return null;
    return <TaskCardNextUpWaitBadge reason={reason} />;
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
