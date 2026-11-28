/**
 * useHomeStateSync.test
 *
 * Task 1579: the shared hook refetches on a changed `home_state` signal and
 * falls back to a 30 s poll only while the signal is not arriving.
 */
import { act, renderHook } from '@testing-library/react';
import { setAppHidden } from '../app-visibility-store';
import { useHomeStateSync } from './useHomeStateSync';

const sse = vi.hoisted(() => {
  const handlers = new Set<(e: MessageEvent) => void>();
  const connections = new Set<(connected: boolean) => void>();
  return {
    handlers,
    connections,
    subscribe: vi.fn((_type: string, handler: (e: MessageEvent) => void) => {
      handlers.add(handler);
      return () => handlers.delete(handler);
    }),
    onConnectionChange: vi.fn((listener: (connected: boolean) => void) => {
      connections.add(listener);
      listener(false);
      return () => connections.delete(listener);
    }),
  };
});
vi.mock('@/lib/sse/shared-event-source', () => ({ sharedEventSource: sse }));

const signal = (data: unknown) =>
  act(async () => {
    const event = { data: JSON.stringify(data) } as MessageEvent;
    for (const handler of [...sse.handlers]) handler(event);
  });
const disconnect = () =>
  act(async () => {
    for (const listener of [...sse.connections]) listener(false);
  });
const advance = (ms: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });

const v1 = { tasks: 't1', executions: 'e1' };
const v2 = { tasks: 't2', executions: 'e1' };

describe('useHomeStateSync', () => {
  const refetch = vi.fn<() => Promise<boolean>>();

  beforeEach(() => {
    vi.useFakeTimers();
    sse.handlers.clear();
    sse.connections.clear();
    sse.subscribe.mockClear();
    refetch.mockReset();
    refetch.mockResolvedValue(true);
    vi.stubGlobal('EventSource', class {});
  });

  afterEach(() => {
    setAppHidden(false);
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  /** Mounted and past the first signal, with the call count reset. */
  async function live(topics: Array<'tasks' | 'executions'> = ['tasks']) {
    const view = renderHook(() => useHomeStateSync(refetch, { topics }));
    await signal(v1);
    refetch.mockClear();
    return view;
  }

  it('refetches once per changed value of a watched topic', async () => {
    await live();
    await signal(v2);
    expect(refetch).toHaveBeenCalledTimes(1);
  });

  it('does nothing for a repeated value or an unwatched topic', async () => {
    await live();
    await signal(v1);
    await signal({ tasks: 't1', executions: 'e2' });
    expect(refetch).not.toHaveBeenCalled();
  });

  it('does not poll while signals keep arriving', async () => {
    await live();
    for (let i = 0; i < 8; i += 1) {
      await advance(15_000);
      await signal(v1);
    }
    expect(refetch).not.toHaveBeenCalled();
  });

  it('falls back to a 30 s poll on disconnect', async () => {
    await live();
    await disconnect();
    await advance(29_999);
    expect(refetch).not.toHaveBeenCalled();
    await advance(1);
    expect(refetch).toHaveBeenCalledTimes(1);
    await advance(30_000);
    expect(refetch).toHaveBeenCalledTimes(2);
  });

  it('falls back to the 30 s poll after 45 s without a signal', async () => {
    await live();
    await advance(45_000 + 29_999);
    expect(refetch).not.toHaveBeenCalled();
    await advance(1);
    expect(refetch).toHaveBeenCalledTimes(1);
  });

  it('refetches once on recovery and stops the fallback poll', async () => {
    await live();
    await disconnect();
    await signal(v1);
    expect(refetch).toHaveBeenCalledTimes(1);
    await advance(40_000);
    expect(refetch).toHaveBeenCalledTimes(1);
  });

  it('polls every 30 s where EventSource does not exist', async () => {
    vi.unstubAllGlobals();
    vi.stubGlobal('EventSource', undefined);
    renderHook(() => useHomeStateSync(refetch, { topics: ['tasks'] }));
    await advance(60_000);
    expect(sse.subscribe).not.toHaveBeenCalled();
    expect(refetch).toHaveBeenCalledTimes(2);
  });

  it('does not refetch while hidden and keeps the change pending', async () => {
    await live();
    setAppHidden(true);
    await signal(v2);
    await disconnect();
    await advance(60_000);
    expect(refetch).not.toHaveBeenCalled();
    setAppHidden(false);
    await signal(v2);
    expect(refetch).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['returns false', () => Promise.resolve(false)],
    ['rejects', () => Promise.reject(new Error('boom'))],
  ])('retries on the next signal when refetch %s', async (_label, failure) => {
    await live();
    refetch.mockImplementationOnce(failure);
    await signal(v2);
    await signal(v2);
    await signal(v2);
    expect(refetch).toHaveBeenCalledTimes(2);
  });

  it('calls once more, after the running call, for a value that arrived meanwhile', async () => {
    await live();
    let finish!: (ok: boolean) => void;
    refetch.mockImplementationOnce(
      () =>
        new Promise<boolean>((resolve) => {
          finish = resolve;
        }),
    );
    await signal(v2);
    await signal({ tasks: 't3', executions: 'e1' });
    await signal({ tasks: 't4', executions: 'e1' });
    expect(refetch).toHaveBeenCalledTimes(1);
    await act(async () => finish(true));
    expect(refetch).toHaveBeenCalledTimes(2);
  });

  it('holds no subscription or timer when disabled', async () => {
    renderHook(() => useHomeStateSync(refetch, { topics: ['tasks'], enabled: false }));
    await advance(120_000);
    expect(sse.subscribe).not.toHaveBeenCalled();
    expect(refetch).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('ignores a payload it cannot read', async () => {
    await live();
    await act(async () => {
      for (const handler of [...sse.handlers]) handler({ data: 'not json' } as MessageEvent);
    });
    await signal(null);
    expect(refetch).not.toHaveBeenCalled();
  });

  it('releases the subscription and timers on unmount', async () => {
    const view = await live();
    view.unmount();
    expect(sse.handlers.size).toBe(0);
    expect(sse.connections.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });
});
