/**
 * BlockingTasksRow
 *
 * The unresolved failed/interrupted task numbers of the supervision page,
 * collapsed to the first few and a "+N" chip that opens the rest.
 */

'use client';

import { useState } from 'react';
import { useTranslations } from 'next-intl';

const COLLAPSED_COUNT = 10;

const CHIP = 'rounded-lg px-2 py-0.5 text-sm tabular-nums bg-zinc-100 dark:bg-zinc-800';

/**
 * Renders the blocking task numbers as a wrapping list inside a `<dl>`.
 *
 * @param taskIds - Blocking task ids in server order / サーバーの順の対象タスク番号
 */
export function BlockingTasksRow({ taskIds }: { taskIds: number[] }) {
  const t = useTranslations('agents.supervision');
  const [expanded, setExpanded] = useState(false);
  const hidden = taskIds.length - COLLAPSED_COUNT;
  const visible = expanded ? taskIds : taskIds.slice(0, COLLAPSED_COUNT);

  return (
    <div
      className="py-2 border-b border-zinc-100 dark:border-zinc-800 last:border-0"
      data-testid="supervision-blocking"
    >
      <div className="flex justify-between gap-4">
        <dt className="text-sm text-zinc-500 dark:text-zinc-400">{t('blockingTasks')}</dt>
        <dd className="text-sm font-medium text-zinc-900 dark:text-zinc-100 text-right tabular-nums">
          {taskIds.length === 0 ? t('none') : taskIds.length}
        </dd>
      </div>
      {taskIds.length > 0 && (
        <dd className="mt-2">
          <ul className="flex flex-wrap gap-1.5">
            {visible.map((id) => (
              <li key={id} className={`${CHIP} text-zinc-800 dark:text-zinc-200`}>
                #{id}
              </li>
            ))}
            {hidden > 0 && (
              <li>
                <button
                  type="button"
                  aria-expanded={expanded}
                  onClick={() => setExpanded((v) => !v)}
                  className={`${CHIP} block font-medium text-indigo-600 hover:bg-indigo-100 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-indigo-500 dark:text-indigo-400 dark:hover:bg-indigo-900/40`}
                >
                  {expanded ? t('blockingTasksLess') : t('blockingTasksMore', { count: hidden })}
                </button>
              </li>
            )}
          </ul>
        </dd>
      )}
    </div>
  );
}
