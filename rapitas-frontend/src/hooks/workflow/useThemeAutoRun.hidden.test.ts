/**
 * useThemeAutoRun.hidden.test
 *
 * Task 1579 (replaces the task 1553 stretched interval): nothing is asked
 * while rapitas is in the background, and returning fetches once at once.
 * jsdom has no EventSource, so the 30 s fallback poll is what is running.
 */
import { renderHook, act } from '@testing-library/react';
import { useThemeAutoRun } from './useThemeAutoRun';
import { setAppHidden } from '@/hooks/common/app-visibility-store';

vi.mock('@/utils/api', () => ({ API_BASE_URL: 'http://test:3001' }));
// The real singleton reconnects on "visible" and would construct an EventSource jsdom lacks.
vi.mock('@/lib/sse/shared-event-source', () => ({
  sharedEventSource: { subscribe: () => () => {}, onConnectionChange: () => () => {} },
}));

function setDocumentHidden(value: boolean) {
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => value });
  document.dispatchEvent(new Event('visibilitychange'));
}

const body = {
  success: true,
  autoRun: { id: 1, themeId: 1, enabled: true, status: 'running', order: 'priority' },
  currentTask: null,
  remainingCount: 0,
};

describe('useThemeAutoRun while hidden', () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    vi.useFakeTimers();
    fetchMock.mockReset();
    fetchMock.mockResolvedValue({ ok: true, json: async () => body });
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    setDocumentHidden(false);
    setAppHidden(false);
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('fetches nothing for two minutes while hidden', async () => {
    setDocumentHidden(true);
    renderHook(() => useThemeAutoRun(1, true));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(120_000);
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('fetches at once when visible again, then every 30 s without a signal', async () => {
    setDocumentHidden(true);
    const { result } = renderHook(() => useThemeAutoRun(1, true));
    await act(async () => {
      setDocumentHidden(false);
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(result.current.loading).toBe(false);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(29_999);
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
