/**
 * useHomeTaskPanel
 *
 * Pins the slide panel's URL encoding and the mount-only restore that used to
 * live inside HomeClientPage.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { useHomeTaskPanel } from '../useHomeTaskPanel';

const visibility = vi.hoisted(() => ({ showTaskDetail: vi.fn(), hideTaskDetail: vi.fn() }));

vi.mock('@/stores/task-detail-visibility-store', () => ({
  useTaskDetailVisibilityStore: () => visibility,
}));

function createParams(search = '', searchQuery = '') {
  return {
    router: { replace: vi.fn() },
    searchParams: new URLSearchParams(search),
    searchQuery,
    setSelectedTaskId: vi.fn(),
    setIsPanelOpen: vi.fn(),
    setTaskLoading: vi.fn(),
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  vi.useRealTimers();
  window.history.replaceState(null, '', '/');
});

describe('useHomeTaskPanel', () => {
  it('opens the panel and encodes it in the URL, keeping the search query', () => {
    const params = createParams('', 'a b');
    const { result } = renderHook(() => useHomeTaskPanel(params));
    act(() => result.current.openTaskPanel(7));
    expect(params.setTaskLoading).toHaveBeenCalledWith(7);
    expect(params.setSelectedTaskId).toHaveBeenCalledWith(7);
    expect(params.setIsPanelOpen).toHaveBeenCalledWith(true);
    expect(visibility.showTaskDetail).toHaveBeenCalledTimes(1);
    expect(params.router.replace).toHaveBeenCalledWith('/?panel=7&search=a%20b');
  });

  it('removes only the panel param on close and clears the selection after 300ms', () => {
    vi.useFakeTimers();
    window.history.replaceState(null, '', '/?panel=7&search=x');
    const params = createParams();
    const { result } = renderHook(() => useHomeTaskPanel(params));
    act(() => result.current.closeTaskPanel());
    expect(params.setIsPanelOpen).toHaveBeenCalledWith(false);
    expect(visibility.hideTaskDetail).toHaveBeenCalledTimes(1);
    expect(params.router.replace).toHaveBeenCalledWith('/?search=x');
    act(() => vi.advanceTimersByTime(299));
    expect(params.setSelectedTaskId).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(1));
    expect(params.setSelectedTaskId).toHaveBeenCalledWith(null);
  });

  it('returns to the bare root when panel was the only param', () => {
    window.history.replaceState(null, '', '/?panel=7');
    const params = createParams();
    const { result } = renderHook(() => useHomeTaskPanel(params));
    act(() => result.current.closeTaskPanel());
    expect(params.router.replace).toHaveBeenCalledWith('/');
  });

  it('restores the panel from the URL once, even across re-renders', () => {
    const params = createParams('panel=9');
    const { rerender } = renderHook((query: string) =>
      useHomeTaskPanel({ ...params, searchQuery: query }),
    );
    rerender('changed');
    rerender('changed again');
    expect(params.setSelectedTaskId).toHaveBeenCalledTimes(1);
    expect(params.setSelectedTaskId).toHaveBeenCalledWith(9);
  });

  it('opens nothing on mount without a panel param', () => {
    const params = createParams();
    renderHook(() => useHomeTaskPanel(params));
    expect(params.setIsPanelOpen).not.toHaveBeenCalled();
    expect(params.router.replace).not.toHaveBeenCalled();
  });
});
