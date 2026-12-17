'use client';
/**
 * CiRepairHoldBanner
 *
 * A pill beside the workflow card's status that says the task is parked for a CI
 * repair, and which repair it waits for. While shown, it refetches the task so the banner goes
 * away after the resume. Not responsible for parking or resuming.
 */
import { useEffect, useState } from 'react';
import Link from 'next/link';
import { SquarePause } from 'lucide-react';
import { useTranslations } from 'next-intl';
import type { CiRepairHold } from '@/types/task-auto-run.types';
import { API_BASE_URL } from '@/utils/api';
import { isPollHidden, resolvePollInterval } from '@/hooks/common/poll-interval';
import { subscribeAppHidden } from '@/hooks/common/app-visibility-store';

const REFETCH_INTERVAL_MS = 10_000;

/**
 * Hold banner with its own refetch loop, which runs only while a hold is shown.
 *
 * @param props.taskId - The parked task. / 保留されたタスク
 * @param props.hold - `task.autoRunCiRepairHold` as received; undefined means
 *   the response was not annotated and keeps the current display. / 注釈の値
 */
export default function CiRepairHoldBanner({
  taskId,
  hold,
}: {
  taskId: number;
  hold: CiRepairHold | null | undefined;
}) {
  const t = useTranslations('autoRun');
  const [source, setSource] = useState(hold);
  const [shown, setShown] = useState(hold ?? null);

  // Only a NEW prop value replaces the state — re-applying the same stale prop
  // would bring a hold back after the refetch saw the resume.
  if (hold !== source) {
    setSource(hold);
    if (hold !== undefined) setShown(hold);
  }

  const isHeld = shown !== null;
  useEffect(() => {
    if (!isHeld) return;
    let cancelled = false;
    let inFlight = false;
    let hidden = isPollHidden();
    let timer: ReturnType<typeof setTimeout>;
    const schedule = () => {
      clearTimeout(timer);
      timer = setTimeout(refetch, resolvePollInterval(REFETCH_INTERVAL_MS, isPollHidden()));
    };
    const refetch = async () => {
      if (cancelled || inFlight) return;
      inFlight = true;
      try {
        const res = await fetch(`${API_BASE_URL}/tasks/${taskId}`);
        if (res.ok) {
          const task: { autoRunCiRepairHold?: CiRepairHold | null } = await res.json();
          // A newer prop restarted the loop; this answer is older than it.
          if (cancelled) return;
          if (task.autoRunCiRepairHold !== undefined) setShown(task.autoRunCiRepairHold);
        }
      } catch {
        // A failed request is no evidence of a resume: keep the banner.
      } finally {
        inFlight = false;
        if (!cancelled) schedule();
      }
    };
    // 可視状態だけではループを作り直さず、未完了の取得を引き継ぐ。
    const onVisibility = () => {
      const nextHidden = isPollHidden();
      if (hidden === nextHidden) return;
      hidden = nextHidden;
      clearTimeout(timer);
      if (inFlight) return;
      if (hidden) schedule();
      else void refetch();
    };
    schedule();
    const unsubscribe = subscribeAppHidden(onVisibility);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      cancelled = true;
      clearTimeout(timer);
      unsubscribe();
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [taskId, source, isHeld]);

  if (!shown) return null;
  const { repairTaskId } = shown;

  return (
    // NOTE: Zinc, not amber: the hold ends by itself and waits on nobody (amber is for a
    // stop that waits on the person). A pill, not a card under the title (user request, 2026-12-17).
    <span
      role="status"
      title={t('ciRepairHold.cardTooltip')}
      className="inline-flex min-w-0 items-center gap-1 rounded-full border border-zinc-300 px-2 py-0.5 text-xs font-medium text-zinc-600 dark:border-zinc-600 dark:text-zinc-300"
    >
      <SquarePause className="h-3 w-3 shrink-0" aria-hidden="true" />
      {repairTaskId == null ? (
        t('ciRepairHold.card')
      ) : (
        <Link href={`/tasks/${repairTaskId}?showHeader=true`} className="hover:underline">
          {t('ciRepairHold.cardWithTask', { taskId: repairTaskId })}
        </Link>
      )}
    </span>
  );
}
