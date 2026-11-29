/**
 * useRevealTaskInList
 *
 * Shows a task in the paginated home list: switches to the page that holds it,
 * scrolls its card into view and outlines it briefly. Used when a task is picked
 * in the auto-run strip. Not responsible for filtering or sorting the list.
 */
import { useCallback, useEffect, useRef } from 'react';

const HIGHLIGHT_CLASSES = ['ring-2', 'ring-indigo-400', 'ring-offset-2', 'rounded-xl'];
const HIGHLIGHT_MS = 1600;
// The new page renders a frame or two after setCurrentPage; give up after ~0.5s.
const MAX_FRAMES = 30;

/**
 * 1-based page that holds the task, or null when the current filters hide it.
 *
 * @param orderedIds - Task ids in list order (filtered and sorted) / 一覧の並び順のID
 * @param taskId - Task to find / 探すタスク
 * @param itemsPerPage - Page size / 1ページの件数
 * @returns Page number, or null / ページ番号（一覧に無ければ null）
 */
export function pageOfTask(
  orderedIds: readonly number[],
  taskId: number,
  itemsPerPage: number,
): number | null {
  const index = orderedIds.indexOf(taskId);
  if (index < 0 || itemsPerPage <= 0) return null;
  return Math.floor(index / itemsPerPage) + 1;
}

/**
 * @param params.orderedIds - Task ids in list order / 一覧の並び順のID
 * @param params.itemsPerPage - Page size / 1ページの件数
 * @param params.setCurrentPage - Page setter of the list / ページの切り替え
 * @returns revealTask(id): true when the task is in the list / 一覧に在れば true
 */
export function useRevealTaskInList({
  orderedIds,
  itemsPerPage,
  setCurrentPage,
}: {
  orderedIds: readonly number[];
  itemsPerPage: number;
  setCurrentPage: (page: number) => void;
}) {
  const frameRef = useRef<number | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (frameRef.current !== null) cancelAnimationFrame(frameRef.current);
      if (timerRef.current !== null) clearTimeout(timerRef.current);
    },
    [],
  );

  return useCallback(
    (taskId: number): boolean => {
      const page = pageOfTask(orderedIds, taskId, itemsPerPage);
      if (page === null) return false;
      setCurrentPage(page);
      if (frameRef.current !== null) cancelAnimationFrame(frameRef.current);
      let frames = 0;
      const find = () => {
        const card = document.querySelector<HTMLElement>(`[data-task-id="${taskId}"]`);
        if (!card) {
          if (++frames < MAX_FRAMES) frameRef.current = requestAnimationFrame(find);
          return;
        }
        frameRef.current = null;
        card.scrollIntoView({ behavior: 'smooth', block: 'center' });
        card.classList.add(...HIGHLIGHT_CLASSES);
        if (timerRef.current !== null) clearTimeout(timerRef.current);
        timerRef.current = setTimeout(
          () => card.classList.remove(...HIGHLIGHT_CLASSES),
          HIGHLIGHT_MS,
        );
      };
      frameRef.current = requestAnimationFrame(find);
      return true;
    },
    [orderedIds, itemsPerPage, setCurrentPage],
  );
}
