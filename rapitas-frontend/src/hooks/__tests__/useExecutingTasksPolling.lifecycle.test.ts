/**
 * useExecutingTasksPolling.lifecycle.test
 *
 * Failure, background and unmount behaviour of the executing-task hook.
 */
import { renderHook, act } from '@testing-library/react';
import { useExecutingTasksPolling } from '../task/useExecutingTasksPolling';
import { useExecutionStateStore } from '@/stores/execution-state-store';
import { useTaskCacheStore } from '@/stores/task-cache-store';
import { setAppHidden } from '../common/app-visibility-store';

vi.mock('@/lib/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
vi.mock('@/utils/api', () => ({ API_BASE_URL: 'http://test:3001' }));

describe('useExecutingTasksPolling lifecycle', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    useExecutionStateStore.setState({ executingTasks: new Map() });
    useTaskCacheStore.setState({ initialized: true });
    Object.defineProperty(document, 'hidden', { value: false, configurable: true });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    setAppHidden(false);
  });

  // バックエンド再起動(1分超)後、カードのスピナーと経過タイマーが止まらなくなる
  // 実測不具合の回帰テスト: 長期エラー時に追跡refだけを空にすると、以降の成功
  // ポーリングは削除ループを回せず、ストアの実行中エントリが永久に残る。
  it('長期接続エラーで実行中エントリをストアからも消す(再起動後にタイマーが止まらない不具合)', async () => {
    let backendUp = true;
    const fetchMock = vi.fn().mockImplementation(() =>
      backendUp
        ? Promise.resolve({
            ok: true,
            json: () =>
              Promise.resolve([{ taskId: 585, executionStatus: 'running', startedAt: null }]),
          })
        : Promise.reject(new Error('fetch failed')),
    );
    vi.stubGlobal('fetch', fetchMock);

    renderHook(() => useExecutingTasksPolling());
    await act(async () => {
      await vi.runOnlyPendingTimersAsync();
    });
    expect(useExecutionStateStore.getState().isTaskExecuting(585)).toBe(true);

    // バックエンド再起動: 1分を超えて接続不能。
    backendUp = false;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(90_000);
    });

    // 復旧を待たずに「実行中」の主張を取り下げること。
    expect(useExecutionStateStore.getState().isTaskExecuting(585)).toBe(false);
  });

  // Regression (2026-12-20): an entry written by the task detail, whose run ended
  // before the list mounted, was unknown to the list and kept its card at 実行中.
  it('clears an entry left by another screen when its run is no longer listed', async () => {
    useExecutionStateStore.getState().setExecutingTask({ taskId: 77, status: 'running' });
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({ ok: true, json: () => Promise.resolve([]) }),
    );

    renderHook(() => useExecutingTasksPolling());
    await act(async () => {
      await vi.runOnlyPendingTimersAsync();
    });

    expect(useExecutionStateStore.getState().isTaskExecuting(77)).toBe(false);
  });

  it('does not poll while the document is hidden', async () => {
    Object.defineProperty(document, 'hidden', { value: true, configurable: true });
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: () => Promise.resolve([]) });
    vi.stubGlobal('fetch', fetchMock);

    renderHook(() => useExecutingTasksPolling());
    await act(async () => {
      await vi.runOnlyPendingTimersAsync();
    });

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('polls immediately when restored from minimize', async () => {
    setAppHidden(true);
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: () => Promise.resolve([]) });
    vi.stubGlobal('fetch', fetchMock);

    renderHook(() => useExecutingTasksPolling());
    await act(async () => {
      await vi.runOnlyPendingTimersAsync();
    });
    expect(fetchMock).not.toHaveBeenCalled();

    await act(async () => {
      setAppHidden(false);
      await vi.runOnlyPendingTimersAsync();
    });

    expect(fetchMock).toHaveBeenCalled();
  });

  it('clears the interval on unmount', () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({ ok: true, json: () => Promise.resolve([]) }),
    );
    const clearSpy = vi.spyOn(global, 'clearInterval');
    const { unmount } = renderHook(() => useExecutingTasksPolling());
    unmount();
    expect(clearSpy).toHaveBeenCalled();
  });
});
