import { act, renderHook, waitFor } from '@testing-library/react';
import { useAppVisibility } from '../common/useAppVisibility';
import { setAppHidden } from '../common/app-visibility-store';

const native = vi.hoisted(() => ({
  invoke: vi.fn(),
  listen: vi.fn(),
}));
vi.mock('@tauri-apps/api/event', () => ({ listen: native.listen }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: native.invoke }));
vi.mock('@tauri-apps/api/window', () => ({
  getCurrentWindow: () => ({ label: 'main' }),
}));

const state = (hidden: boolean) => ({ label: 'main', hidden });

/** A query answer that arrives only when the test says so. */
function deferred() {
  let resolve!: (value: unknown) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<unknown>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('native visibility reconciliation', () => {
  beforeEach(() => {
    Object.defineProperty(window, '__TAURI_INTERNALS__', { value: {}, configurable: true });
    native.listen.mockReset().mockResolvedValue(vi.fn());
    native.invoke.mockReset().mockResolvedValue(state(false));
    setAppHidden(false);
  });
  afterEach(() => {
    Reflect.deleteProperty(window, '__TAURI_INTERNALS__');
    setAppHidden(false);
  });

  it('clears stale hidden state when mounting after a missed restore event', async () => {
    setAppHidden(true);
    const { result } = renderHook(() => useAppVisibility());
    await waitFor(() => expect(result.current).toBe(false));
  });

  it('reconciles native state on focus after a missed restore event', async () => {
    native.invoke.mockResolvedValue(state(true));
    const { result } = renderHook(() => useAppVisibility());
    await waitFor(() => expect(result.current).toBe(true));
    native.invoke.mockResolvedValue(state(false));
    act(() => window.dispatchEvent(new Event('focus')));
    await waitFor(() => expect(result.current).toBe(false));
  });

  it('asks only once the subscription is registered', async () => {
    let registered!: (unlisten: () => void) => void;
    native.listen.mockReturnValue(
      new Promise<() => void>((r) => {
        registered = r;
      }),
    );
    renderHook(() => useAppVisibility());
    await waitFor(() => expect(native.listen).toHaveBeenCalled());
    expect(native.invoke).not.toHaveBeenCalled();
    await act(async () => registered(vi.fn()));
    expect(native.invoke).toHaveBeenCalledTimes(1);
  });

  it('does not overwrite a newer native event with an older query result', async () => {
    const query = deferred();
    native.invoke.mockReturnValue(query.promise);
    const { result } = renderHook(() => useAppVisibility());
    await waitFor(() => expect(native.invoke).toHaveBeenCalled());
    act(() => native.listen.mock.calls[0][1]({ payload: state(true) }));
    await act(async () => query.resolve(state(false)));
    expect(result.current).toBe(true);
  });

  it('does not let an older failed query undo a newer native event', async () => {
    const query = deferred();
    native.invoke.mockReturnValue(query.promise);
    const { result } = renderHook(() => useAppVisibility());
    await waitFor(() => expect(native.invoke).toHaveBeenCalled());
    act(() => native.listen.mock.calls[0][1]({ payload: state(true) }));
    await act(async () => query.reject(new Error('bridge gone')));
    expect(result.current).toBe(true);
  });

  it("keeps the query's answer when another window's event arrives first", async () => {
    const query = deferred();
    native.invoke.mockReturnValue(query.promise);
    const { result } = renderHook(() => useAppVisibility());
    await waitFor(() => expect(native.invoke).toHaveBeenCalled());
    act(() => native.listen.mock.calls[0][1]({ payload: { label: 'rapi-float', hidden: false } }));
    await act(async () => query.resolve(state(true)));
    expect(result.current).toBe(true);
  });

  it.each([
    ['fails', () => Promise.reject(new Error('bridge gone'))],
    ['answers nonsense', () => Promise.resolve('nonsense')],
  ])('treats the window as shown when the query %s', async (_name, answer) => {
    setAppHidden(true);
    native.invoke.mockImplementation(answer);
    const { result } = renderHook(() => useAppVisibility());
    await waitFor(() => expect(result.current).toBe(false));
  });

  it('ignores an answer that arrives after unmounting', async () => {
    const query = deferred();
    native.invoke.mockReturnValue(query.promise);
    const { result, unmount } = renderHook(() => useAppVisibility());
    await waitFor(() => expect(native.invoke).toHaveBeenCalled());
    unmount();
    await act(async () => query.resolve(state(true)));
    expect(result.current).toBe(false);
    const { result: next } = renderHook(() => useAppVisibility());
    expect(next.current).toBe(false);
  });
});
