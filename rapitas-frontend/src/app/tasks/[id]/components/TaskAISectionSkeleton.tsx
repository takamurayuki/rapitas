/**
 * TaskAISectionSkeleton
 *
 * Placeholder shown while the execution status of a task is being restored.
 */

/**
 * @param props.embedded - Rendered inside another card (no own border) / 他カード内表示
 */
export function TaskAISectionSkeleton({ embedded }: { embedded: boolean }) {
  return (
    <div
      className={
        embedded
          ? 'animate-pulse border-t border-zinc-200 dark:border-zinc-700'
          : 'bg-white dark:bg-indigo-dark-900 rounded-lg border border-zinc-200 dark:border-zinc-800 overflow-hidden animate-pulse'
      }
    >
      <div className="px-4 py-2.5 flex items-center gap-2 border-b border-zinc-100 dark:border-zinc-800">
        <div className="w-4 h-4 bg-zinc-200 dark:bg-zinc-700 rounded" />
        <div className="h-4 bg-zinc-200 dark:bg-zinc-700 rounded w-32" />
      </div>
      <div className="p-6">
        <div className="flex items-start gap-4">
          <div className="w-14 h-14 rounded-2xl bg-zinc-200 dark:bg-zinc-700" />
          <div className="flex-1 space-y-3">
            <div className="h-5 bg-zinc-200 dark:bg-zinc-700 rounded w-48" />
            <div className="h-4 bg-zinc-200 dark:bg-zinc-700 rounded w-64" />
          </div>
        </div>
      </div>
    </div>
  );
}
