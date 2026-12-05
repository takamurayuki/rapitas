'use client';
/**
 * useHomeTaskPanel
 *
 * Opens and closes the home page's task slide panel and mirrors it in the URL.
 * Not responsible for the panel's contents or its state storage.
 */
import { useCallback, useEffect } from 'react';
import { useTaskDetailVisibilityStore } from '@/stores/task-detail-visibility-store';

interface UseHomeTaskPanelParams {
  router: { replace: (href: string) => void };
  searchParams: { get: (name: string) => string | null };
  searchQuery: string;
  setSelectedTaskId: (taskId: number | null) => void;
  setIsPanelOpen: (open: boolean) => void;
  setTaskLoading: (taskId: number) => void;
}

/**
 * Slide panel handlers, including the restore of `?panel=` on mount.
 *
 * @param params - Router, URL state and panel setters. / ルーターとURL、パネルの setter
 * @returns Handlers that open and close the panel. / パネルを開閉する関数
 */
export function useHomeTaskPanel({
  router,
  searchParams,
  searchQuery,
  setSelectedTaskId,
  setIsPanelOpen,
  setTaskLoading,
}: UseHomeTaskPanelParams) {
  const { showTaskDetail, hideTaskDetail } = useTaskDetailVisibilityStore();

  const openTaskPanel = useCallback(
    (taskId: number) => {
      setTaskLoading(taskId);
      setSelectedTaskId(taskId);
      setIsPanelOpen(true);
      showTaskDetail();
      // NOTE: Encode the open panel in the URL so router.back() from the note split view
      // returns here with ?panel=taskId, allowing the mount effect below to re-open it.
      router.replace(
        `/?panel=${taskId}${searchQuery ? `&search=${encodeURIComponent(searchQuery)}` : ''}`,
      );
    },
    [router, searchQuery, showTaskDetail, setSelectedTaskId, setIsPanelOpen, setTaskLoading],
  );

  const closeTaskPanel = useCallback(() => {
    setIsPanelOpen(false);
    hideTaskDetail();
    setTimeout(() => setSelectedTaskId(null), 300);
    // Remove panel param from URL, preserving other params (e.g. ?search=).
    const params = new URLSearchParams(window.location.search);
    params.delete('panel');
    const qs = params.toString();
    router.replace('/' + (qs ? `?${qs}` : ''));
  }, [router, hideTaskDetail, setIsPanelOpen, setSelectedTaskId]);

  // Restore slide panel after returning from the note split view via router.back().
  useEffect(() => {
    const panelTaskId = searchParams.get('panel');
    if (panelTaskId) {
      openTaskPanel(Number(panelTaskId));
    }
    // NOTE: [] is intentional — runs once on mount only to restore URL-encoded panel state.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return { openTaskPanel, closeTaskPanel };
}
