'use client';

/**
 * TaskIdChip
 *
 * Shows a task's ID as "#1781" before its title, so the task can be named in a
 * conversation or a search. Clicking copies the ID. Not responsible for
 * navigation: the click never reaches the row or the title link.
 */
import { useEffect, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';

const COPIED_RESET_MS = 1500;

interface TaskIdChipProps {
  /** The task's numeric ID. */
  id: number;
  /** Extra classes for sizing in the host (card vs detail header). */
  className?: string;
  /**
   * Prefix the number with a "Task ID" label. For places where "#1781" stands
   * alone with no title beside it (the detail toolbar) and would not read as an ID.
   */
  withLabel?: boolean;
}

/**
 * Muted "#id" label that copies the ID on click.
 *
 * @param props - The task ID and optional classes / タスク ID と追加クラス
 */
export function TaskIdChip({ id, className = '', withLabel = false }: TaskIdChipProps) {
  const t = useTranslations('task');
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );

  const label = copied ? t('taskCard.taskIdCopied') : t('taskCard.copyTaskId');

  return (
    <button
      type="button"
      onClick={(e) => {
        // The chip sits inside clickable rows and title links; copying must not open the task.
        e.stopPropagation();
        e.preventDefault();
        void navigator.clipboard
          ?.writeText(`#${id}`)
          .then(() => {
            setCopied(true);
            if (timer.current) clearTimeout(timer.current);
            timer.current = setTimeout(() => setCopied(false), COPIED_RESET_MS);
          })
          .catch(() => {});
      }}
      title={label}
      aria-label={`${label}: #${id}`}
      className={`shrink-0 rounded px-1 font-mono tabular-nums text-zinc-400 outline-none transition-colors hover:bg-zinc-100 hover:text-zinc-600 focus-visible:ring-2 focus-visible:ring-indigo-500 dark:text-zinc-500 dark:hover:bg-zinc-800 dark:hover:text-zinc-300 ${
        copied ? 'text-emerald-600 dark:text-emerald-400' : ''
      } ${className}`}
    >
      {withLabel && <span className="mr-1 font-sans">{t('taskCard.taskIdLabel')}</span>}#{id}
    </button>
  );
}
