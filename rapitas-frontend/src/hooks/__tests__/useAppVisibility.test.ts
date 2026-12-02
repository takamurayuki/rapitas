import { renderHook, act, waitFor } from '@testing-library/react';
import { useAppVisibility } from '../common/useAppVisibility';
import { setAppHidden } from '../common/app-visibility-store';

type Handler = (e: { payload: unknown }) => void;

describe('useAppVisibility', () => {
  const mockInvoke = vi.fn();

  beforeEach(() => {
    mockInvoke.mockReset().mockResolvedValue({ label: 'main', hidden: false });
    vi.doMock('@tauri-apps/api/window', () => ({
      getCurrentWindow: () => ({ label: 'main' }),
    }));
    vi.doMock('@tauri-apps/api/core', () => ({ invoke: mockInvoke }));
  });
  afterEach(() => {
    setAppHidden(false);
    // @ts-expect-error test cleanup of injected Tauri marker
    delete window.__TAURI_INTERNALS__;
    vi.doUnmock('@tauri-apps/api/event');
    vi.doUnmock('@tauri-apps/api/window');
    vi.doUnmock('@tauri-apps/api/core');
  });

  it('非Tauri環境ではlistenを呼ばずfalseを返すこと', () => {
    const { result } = renderHook(() => useAppVisibility());
    expect(result.current).toBe(false);
    expect(mockInvoke).not.toHaveBeenCalled();
  });

  describe('Tauri環境', () => {
    function mountInTauri() {
      // @ts-expect-error injecting a minimal Tauri internals stub for the test
      window.__TAURI_INTERNALS__ = {};
      const mockUnlisten = vi.fn();
      const mockListen = vi.fn(async (_event: string, _cb: Handler) => mockUnlisten);
      vi.doMock('@tauri-apps/api/event', () => ({ listen: mockListen }));
      const hook = renderHook(() => useAppVisibility());
      return { ...hook, mockListen, mockUnlisten };
    }

    it('app://visibilityイベント購読でhidden状態が伝播すること', async () => {
      const { result, unmount, mockListen, mockUnlisten } = mountInTauri();

      await waitFor(() => expect(mockInvoke).toHaveBeenCalledWith('get_window_visibility'));

      expect(mockListen).toHaveBeenCalledWith('app://visibility', expect.any(Function));
      expect(result.current).toBe(false);

      const handler = mockListen.mock.calls[0][1];
      act(() => handler({ payload: { label: 'main', hidden: true } }));
      expect(result.current).toBe(true);
      act(() => handler({ payload: { label: 'main', hidden: false } }));
      expect(result.current).toBe(false);

      unmount();
      await waitFor(() => expect(mockUnlisten).toHaveBeenCalledTimes(1));
    });

    it('別のウィンドウ宛てや不正なイベントを無視すること', async () => {
      const { result, mockListen } = mountInTauri();
      await waitFor(() => expect(mockInvoke).toHaveBeenCalled());
      const handler = mockListen.mock.calls[0][1];

      act(() => handler({ payload: { label: 'rapi-float', hidden: true } }));
      act(() => handler({ payload: { hidden: true } }));
      act(() => handler({ payload: null }));

      expect(result.current).toBe(false);
    });

    it('アンマウント時に購読解除されること', async () => {
      const { unmount, mockListen, mockUnlisten } = mountInTauri();

      await waitFor(() => expect(mockListen).toHaveBeenCalled());

      unmount();

      await waitFor(() => expect(mockUnlisten).toHaveBeenCalledTimes(1));
    });
  });
});
