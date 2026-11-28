/**
 * home-request-count.test
 *
 * Task 1579: counts the requests the four former Home pollers issue over 60 s
 * (an execution running, a non-head task selected). With the change signal
 * alive the count is zero; hidden and disconnected cases are covered too.
 */
import { act, renderHook } from '@testing-library/react';
import { useSelectedTaskStatus } from '@/app/home/_components/useSelectedTaskStatus';
import { useResumableExecutions } from '@/components/resumable-executions/useResumableExecutions';
import { useExecutingTasksPolling } from '@/hooks/task/useExecutingTasksPolling';
import { useThemeAutoRun } from '@/hooks/workflow/useThemeAutoRun';
import { useExecutionStateStore } from '@/stores/execution-state-store';
import { useTaskCacheStore } from '@/stores/task-cache-store';
import { setAppHidden } from '../app-visibility-store';

const sse = vi.hoisted(() => {
  const handlers = new Set<(e: MessageEvent) => void>();
  const connections = new Set<(connected: boolean) => void>();
  return {
    handlers,
    connections,
    subscribe: (_type: string, handler: (e: MessageEvent) => void) => {
      handlers.add(handler);
      return () => handlers.delete(handler);
    },
    onConnectionChange: (listener: (connected: boolean) => void) => {
      connections.add(listener);
      listener(false);
      return () => connections.delete(listener);
    },
  };
});
vi.mock('@/lib/sse/shared-event-source', () => ({ sharedEventSource: sse }));
vi.mock('@/utils/api', () => ({
  API_BASE_URL: 'http://api.test',
  fetchWithRetry: (url: string, init?: RequestInit) => fetch(url, init),
}));
vi.mock('@/lib/logger', () => ({
  createLogger: () => ({ error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() }),
}));
// Stable identities, as next-intl gives: a new `t` per render would re-create fetchers.
const translate = (key: string) => key;
vi.mock('next-intl', () => ({ useTranslations: () => translate }));
vi.mock('@/hooks/common/useBackendHealth', () => ({
  useBackendHealth: () => ({ isConnected: true, isIntentionalRestart: false }),
}));
const toast = { showToast: () => {} };
vi.mock('@/components/ui/toast/ToastContainer', () => ({ useToast: () => toast }));

const calls: string[] = [];
const running = { id: 1, taskId: 10, sessionId: 5, executionStatus: 'running', status: 'running' };

function respond(url: string): unknown {
  if (url.includes('/auto-run')) {
    return { success: true, autoRun: { status: 'running' }, currentTask: null };
  }
  if (url.includes('/tasks/executing')) return [running];
  if (url.includes('/resumable-executions')) return [running];
  if (url.includes('/tasks?since=')) return { incremental: true, tasks: [], totalCount: 0 };
  if (url.includes('/settings')) return { autoResumeInterruptedTasks: false };
  return { workflowStatus: 'in_progress', workflowMode: 'standard' };
}

function counts(): Record<string, number> {
  const result: Record<string, number> = {};
  for (const url of calls) {
    const key = url.replace('http://api.test', '').replace(/since=.*/, 'since=');
    result[key] = (result[key] ?? 0) + 1;
  }
  return result;
}

const advance = (ms: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
const signal = (tasks: string, executions: string) =>
  act(async () => {
    const event = { data: JSON.stringify({ tasks, executions }) } as MessageEvent;
    for (const handler of [...sse.handlers]) handler(event);
    await vi.advanceTimersByTimeAsync(0);
  });

const mountAll = () =>
  renderHook(() => {
    useThemeAutoRun(1, true);
    useSelectedTaskStatus(11);
    useExecutingTasksPolling();
    useResumableExecutions();
  });

describe('Home requests per minute (task 1579)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    calls.length = 0;
    sse.handlers.clear();
    sse.connections.clear();
    sessionStorage.clear();
    useExecutionStateStore.setState({ executingTasks: new Map() });
    useTaskCacheStore.setState({
      initialized: true,
      tasks: [],
      lastFetchedAt: '2026-01-01T00:00:00.000Z',
    });
    vi.stubGlobal('EventSource', class {});
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        calls.push(String(url));
        return { ok: true, status: 200, headers: new Headers(), json: async () => respond(url) };
      }),
    );
  });

  afterEach(() => {
    setAppHidden(false);
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('issues nothing in 60 s while the signal is alive and nothing changes', async () => {
    mountAll();
    await advance(0);
    await signal('t1', 'e1');
    await advance(0);
    calls.length = 0;
    for (let i = 0; i < 4; i += 1) {
      await advance(15_000);
      await signal('t1', 'e1');
    }
    console.info('[task-1579] requests per 60 s (signal alive):', JSON.stringify(counts()));
    expect(counts()).toEqual({});
  });

  it('refetches each endpoint once for one change signal', async () => {
    mountAll();
    await advance(0);
    await signal('t1', 'e1');
    await advance(0);
    calls.length = 0;
    await signal('t2', 'e2');
    expect(counts()).toEqual({
      '/themes/1/auto-run': 1,
      '/tasks/11': 1,
      '/tasks/executing': 1,
      '/agents/resumable-executions': 1,
      '/tasks?since=': 1,
    });
  });

  it('returns to the 30 s fallback when the stream drops, and stops again on recovery', async () => {
    mountAll();
    await advance(0);
    await signal('t1', 'e1');
    await act(async () => {
      for (const listener of [...sse.connections]) listener(false);
    });
    calls.length = 0;
    await advance(60_000);
    console.info('[task-1579] requests per 60 s (disconnected):', JSON.stringify(counts()));
    expect(counts()['/themes/1/auto-run']).toBe(2);
    expect(counts()['/tasks/11']).toBe(2);
    expect(counts()['/tasks/executing']).toBe(2);
    expect(counts()['/agents/resumable-executions']).toBe(2);

    await signal('t1', 'e1');
    calls.length = 0;
    await advance(40_000);
    expect(counts()).toEqual({});
  });

  const readers = [
    {
      name: '選択タスク',
      useRead: () => useSelectedTaskStatus(11)?.workflowStatus,
      old: { workflowStatus: 'draft', workflowMode: 'standard' },
      expected: 'in_progress',
    },
    {
      name: '自動実行',
      useRead: () => useThemeAutoRun(1, true).data?.autoRun.status,
      old: { success: true, autoRun: { status: 'paused' } },
      expected: 'running',
    },
    {
      name: '実行中タスク',
      useRead: () => {
        useExecutingTasksPolling();
        return useExecutionStateStore.getState().executingTasks.get(10)?.status;
      },
      old: [{ ...running, executionStatus: 'waiting_for_input' }],
      expected: 'running',
    },
    {
      name: '再開対象',
      useRead: () => useResumableExecutions().executions[0]?.status,
      old: [{ ...running, status: 'interrupted' }],
      expected: 'running',
    },
  ];

  describe.each(readers)('$name の応答競合', ({ useRead, old, expected }) => {
    it.each([
      ['初回', false, false],
      ['復帰', true, false],
      ['初回の失敗', false, true],
      ['復帰の失敗', true, true],
    ])('%s の遅延応答が通知取得の成功値を巻き戻さない', async (_label, restored, fails) => {
      let finish!: (value: Response) => void;
      let fail!: (reason: Error) => void;
      const pending = new Promise<Response>((resolve, reject) => {
        finish = resolve;
        fail = reject;
      });
      if (restored) setAppHidden(true);
      const fetchMock = vi.mocked(fetch);
      const original = fetchMock.getMockImplementation()!;
      let held = false;
      fetchMock.mockImplementation((input, init) => {
        if (!held && !String(input).includes('/settings')) {
          held = true;
          return pending;
        }
        return original(input, init);
      });
      const { result } = renderHook(useRead);
      if (restored) await act(async () => setAppHidden(false));
      expect(held).toBe(true);
      await signal('t1', 'e1');
      expect(result.current).toBe(expected);
      await act(async () => {
        if (fails) fail(new Error('遅延した取得の失敗'));
        else finish({ ok: true, json: async () => old } as Response);
      });
      expect(result.current).toBe(expected);
      calls.length = 0;
      for (let i = 0; i < 4; i += 1) {
        await advance(15_000);
        await signal('t1', 'e1');
      }
      expect(result.current).toBe(expected);
      expect(counts()).toEqual({});
    });
  });

  it.each([
    ['minimized', () => setAppHidden(true), () => setAppHidden(false)],
    [
      'document hidden',
      () => Object.defineProperty(document, 'hidden', { value: true, configurable: true }),
      () => {
        Object.defineProperty(document, 'hidden', { value: false, configurable: true });
        document.dispatchEvent(new Event('visibilitychange'));
      },
    ],
  ])('useSelectedTaskStatus asks nothing while %s, then once on return', async (_l, hide, show) => {
    hide();
    renderHook(() => useSelectedTaskStatus(11));
    await signal('t1', 'e1');
    await signal('t2', 'e1');
    await advance(120_000);
    expect(calls).toEqual([]);
    await act(async () => {
      show();
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(counts()).toEqual({ '/tasks/11': 1 });
  });
});
