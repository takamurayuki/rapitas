/** 非表示中の12件の取得間隔、復帰時の1回取得、除外2件の不増加を検証する。 */
import { act, cleanup, render, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolvePollInterval } from './poll-interval';
import { getAppHidden, setAppHidden } from './app-visibility-store';
import { useRapiAvatarState } from '@/components/rapi-avatar/state/useRapiAvatarState';
import { useExecutionDashboardData } from '@/feature/execution-dashboard/useExecutionDashboardData';
import { useTaskDetailPolling } from '@/app/tasks/[id]/hooks/useTaskDetailPolling';
import { useTaskPreviewPolling } from '@/app/tasks/[id]/components/useTaskPreviewPolling';
import { useSubtaskPolling } from '@/app/tasks/[id]/components/useSubtaskPolling';
import { useExecutionStateRecheck } from '@/feature/developer-mode/hooks/useExecutionStateRecheck';
import { PhaseTimeline } from '@/feature/developer-mode/components/phase-timeline/PhaseTimeline';
import CiStatusBadge from '@/feature/tasks/components/detail/CiStatusBadge';
import CiRepairHoldBanner from '@/app/tasks/[id]/components/workflow-section/CiRepairHoldBanner';
import { useWorkflowFiles } from '@/hooks/workflow/useWorkflowFiles';
import { useSelectedTaskStatus } from '@/app/home/_components/useSelectedTaskStatus';
import GlobalPomodoroWidget from '@/feature/tasks/pomodoro/GlobalPomodoroWidget';
import { usePomodoroStore } from '@/feature/tasks/pomodoro/pomodoro-store';
import { useExecutionPolling } from '@/feature/developer-mode/hooks/useExecutionPolling';
import { useWorkflowTracking } from '@/components/workflow/viewer/useWorkflowTracking';

// A stable `t`: useWorkflowFiles lists it as a dependency, so a fresh one per render would loop.
vi.mock('next-intl', () => {
  const t = (key: string) => key;
  return { useTranslations: () => t };
});
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock('@/utils/api', () => ({ API_BASE_URL: 'http://test:3001' }));
vi.mock('@/feature/tasks/pomodoro/pomodoro-float-launcher', () => ({
  openPomodoroFloatWindow: vi.fn(),
}));

let connectionListener: ((connected: boolean) => void) | null = null;
vi.mock('@/lib/sse/shared-event-source', () => ({
  sharedEventSource: {
    subscribe: () => () => {},
    onConnectionChange: (cb: (connected: boolean) => void) => {
      connectionListener = cb;
      return () => {};
    },
    isConnected: () => false,
  },
}));

const executePoll = vi.fn();
vi.mock('@/feature/developer-mode/hooks/execution-poll-handlers', () => ({
  executePoll: (...args: unknown[]) => executePoll(...args),
}));

const fetchMock = vi.fn();
const calls = (part: string) =>
  fetchMock.mock.calls.filter(([url]) => String(url).includes(part)).length;

/** Delays handed to setInterval / setTimeout since the last reset. */
let timerDelays: number[] = [];

function respond(url: string) {
  const body = url.includes('/ci-status')
    ? { status: 'pending', prNumber: 1, prState: 'open' }
    : url.includes('/files')
      ? {
          research: { exists: false },
          question: { exists: false },
          plan: { exists: false },
          verify: { exists: false },
          workflowStatus: 'in_progress',
        }
      : url.includes('phase-timeline')
        ? { success: true, workflowMode: 'standard', taskStatus: 'in-progress', phases: [] }
        : { id: 1, autoRunCiRepairHold: { repairTaskId: 2 }, activeExecutions: 0 };
  return Promise.resolve({
    ok: true,
    status: 200,
    json: () => Promise.resolve(body),
    blob: () => Promise.resolve(new Blob()),
  });
}

const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const setHidden = (value: boolean) => act(() => setAppHidden(value));

beforeEach(() => {
  vi.useFakeTimers();
  fetchMock.mockReset();
  fetchMock.mockImplementation((url: string) => respond(String(url)));
  vi.stubGlobal('fetch', fetchMock);
  executePoll.mockReset();
  connectionListener = null;
  timerDelays = [];
  for (const name of ['setInterval', 'setTimeout'] as const) {
    const original = globalThis[name];
    vi.spyOn(globalThis, name).mockImplementation(((fn: () => void, delay?: number) => {
      if (typeof delay === 'number') timerDelays.push(delay);
      return (original as (f: () => void, d?: number) => unknown)(fn, delay);
    }) as typeof globalThis.setInterval);
  }
});

afterEach(() => {
  cleanup();
  act(() => setAppHidden(false));
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  usePomodoroStore.setState({ isTimerRunning: false, taskId: null });
});

/**
 * Drives one poll through hide → stretched cadence → return.
 *
 * @param spec.base - Visible interval. / 表示中の間隔
 * @param spec.count - Number of requests so far. / これまでの取得回数
 * @param spec.skipsWhileHidden - Poll was already skipped while hidden. / 非表示中はスキップ済み
 * @param spec.refetchesOnReturn - A request runs at once on return. / 復帰時に即時取得
 */
async function expectStretch(spec: {
  base: number;
  count: () => number;
  skipsWhileHidden?: boolean;
  refetchesOnReturn?: boolean;
}) {
  const stretched = resolvePollInterval(spec.base, true);
  expect(stretched).toBeGreaterThan(spec.base);
  await advance(0);
  const baseline = spec.count();
  expect(baseline).toBeGreaterThan(0);

  // Visible: one request per base interval.
  await advance(spec.base);
  expect(spec.count()).toBe(baseline + 1);

  // Going to the background fetches nothing and re-arms at the stretched value.
  timerDelays = [];
  await setHidden(true);
  await advance(0);
  expect(spec.count()).toBe(baseline + 1);
  expect(timerDelays).toContain(stretched);

  // No request until the stretched interval has elapsed.
  await advance(stretched - 1);
  expect(spec.count()).toBe(baseline + 1);
  await advance(1);
  expect(spec.count()).toBe(baseline + (spec.skipsWhileHidden ? 1 : 2));

  // Return: base interval again, and one immediate request where promised.
  const before = spec.count();
  timerDelays = [];
  await setHidden(false);
  await advance(0);
  expect(spec.count()).toBe(before + (spec.refetchesOnReturn === false ? 0 : 1));
  expect(timerDelays).toContain(spec.base);
  const afterReturn = spec.count();
  await advance(spec.base);
  expect(spec.count()).toBe(afterReturn + 1);
}

describe('hidden polling — 12 stretched polls', () => {
  it('useRapiAvatarState: /health every 30 s', async () => {
    renderHook(() => useRapiAvatarState());
    await expectStretch({ base: 30_000, count: () => calls('/health') });
  });

  it('useExecutionDashboardData: 10 s, skipped while hidden', async () => {
    renderHook(() => useExecutionDashboardData());
    await expectStretch({
      base: 10_000,
      count: () => calls('/workflow/execution-dashboard'),
      skipsWhileHidden: true,
    });
  });

  it('useTaskDetailPolling: task refresh 5 s', async () => {
    const refreshTask = vi.fn().mockResolvedValue(undefined);
    renderHook(() =>
      useTaskDetailPolling({
        resolvedTaskId: '7',
        hasTask: true,
        workflowStatus: 'in_progress',
        isAgentExecuting: false,
        refreshTask,
      }),
    );
    // No request on mount: the first one is the first tick (offset keeps the baseline > 0).
    expect(refreshTask).not.toHaveBeenCalled();
    await expectStretch({ base: 5000, count: () => refreshTask.mock.calls.length + 1 });
  });

  it('useTaskDetailPolling: no poll for a finished workflow, none while hidden', async () => {
    const refreshTask = vi.fn().mockResolvedValue(undefined);
    renderHook(() =>
      useTaskDetailPolling({
        resolvedTaskId: '7',
        hasTask: true,
        workflowStatus: 'completed',
        isAgentExecuting: false,
        refreshTask,
      }),
    );
    await setHidden(true);
    await advance(120_000);
    await setHidden(false);
    await advance(120_000);
    expect(refreshTask).not.toHaveBeenCalled();
  });

  it('useTaskPreviewPolling: screenshot 3 s while active', async () => {
    const fetchScreenshot = vi.fn().mockResolvedValue(undefined);
    renderHook(() =>
      useTaskPreviewPolling({
        taskId: 7,
        phase: 'active',
        requestIdRef: { current: 0 },
        setState: vi.fn(),
        fetchScreenshot,
      }),
    );
    await expectStretch({ base: 3000, count: () => fetchScreenshot.mock.calls.length });
  });

  it('useTaskPreviewPolling: status check 2 s while starting', async () => {
    renderHook(() =>
      useTaskPreviewPolling({
        taskId: 7,
        phase: 'starting',
        requestIdRef: { current: 0 },
        setState: vi.fn(),
        fetchScreenshot: vi.fn(),
      }),
    );
    await advance(2000);
    expect(calls('/preview/status')).toBe(1);
    timerDelays = [];
    await setHidden(true);
    expect(timerDelays).toContain(resolvePollInterval(2000, true));
    await advance(resolvePollInterval(2000, true) - 1);
    expect(calls('/preview/status')).toBe(1);
    await advance(1);
    expect(calls('/preview/status')).toBe(2);
    await setHidden(false);
    expect(calls('/preview/status')).toBe(3);
    await advance(1999);
    expect(calls('/preview/status')).toBe(3);
    await advance(1);
    expect(calls('/preview/status')).toBe(4);
  });

  it('useSubtaskPolling: parent task 15 s while executing', async () => {
    renderHook(() =>
      useSubtaskPolling({ active: true, taskId: 7, resolvedTaskId: '7', setTask: vi.fn() }),
    );
    await act(async () => {});
    const count = () => calls('/tasks/7');
    // No request on mount: the first one is the first tick.
    expect(count()).toBe(0);
    await expectStretch({ base: 15_000, count: () => count() + 1 });
  });

  it('useExecutionStateRecheck: restore 5 s while not executing', async () => {
    const restore = vi.fn().mockResolvedValue(null);
    renderHook(() => useExecutionStateRecheck({ enabled: true, restore }));
    await advance(5000);
    const count = () => restore.mock.calls.length;
    expect(count()).toBe(1);
    timerDelays = [];
    await setHidden(true);
    expect(timerDelays).toContain(resolvePollInterval(5000, true));
    await advance(resolvePollInterval(5000, true) - 1);
    expect(count()).toBe(1);
    await advance(1);
    expect(count()).toBe(2);
    await setHidden(false);
    expect(count()).toBe(3);
    await advance(4999);
    expect(count()).toBe(3);
    await advance(1);
    expect(count()).toBe(4);
  });

  it('PhaseTimeline: 5 s refetch while running', async () => {
    render(<PhaseTimeline taskId={7} isRunning liveLogs={[]} />);
    await expectStretch({ base: 5000, count: () => calls('phase-timeline') });
  });

  it('CiStatusBadge: 30 s while the PR is open', async () => {
    render(<CiStatusBadge taskId={7} />);
    await expectStretch({ base: 30_000, count: () => calls('/ci-status') });
  });

  it('CiRepairHoldBanner: 10 s recursive timer, re-evaluated on each round', async () => {
    render(<CiRepairHoldBanner taskId={1} hold={{ repairTaskId: 2 }} />);
    const count = () => calls('/tasks/1');
    await advance(10_000);
    expect(count()).toBe(1);
    timerDelays = [];
    await setHidden(true);
    expect(timerDelays).toContain(resolvePollInterval(10_000, true));
    await advance(resolvePollInterval(10_000, true) - 1);
    expect(count()).toBe(1);
    await advance(1);
    expect(count()).toBe(2);
    // The round that just ran booked the next one at the stretched value too.
    await advance(resolvePollInterval(10_000, true));
    expect(count()).toBe(3);
    await setHidden(false);
    expect(count()).toBe(4);
    await advance(10_000);
    expect(count()).toBe(5);
  });

  it('useWorkflowFiles: review refresh 10 s while in_progress, skipped while hidden', async () => {
    renderHook(() => useWorkflowFiles(7));
    await advance(0);
    await expectStretch({
      base: 10_000,
      count: () => calls('/files'),
      skipsWhileHidden: true,
    });
  });

  it('ホーム同期: 実際の呼び出し元で復帰直後に1回だけ取得する', async () => {
    renderHook(() => useSelectedTaskStatus(7));
    await expectStretch({ base: 30_000, count: () => calls('/tasks/7'), skipsWhileHidden: true });
  });

  it('GlobalPomodoroWidget: task existence check 30 s while the timer runs', async () => {
    usePomodoroStore.setState({ _hasHydrated: true, isTimerRunning: true, taskId: 7 });
    render(<GlobalPomodoroWidget />);
    await expectStretch({ base: 30_000, count: () => calls('/tasks/7') });
  });
});

describe('復帰・再開始時の競合', () => {
  it('ワークフロー: 既存viewerの復帰購読と重なっても取得は1回', async () => {
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    renderHook(() => {
      const files = useWorkflowFiles(7);
      useWorkflowTracking({
        taskId: 7,
        status: files.workflowStatus,
        isExecuting: false,
        fetchedStatus: files.workflowStatus,
        refetch: files.refetch,
      });
    });
    await advance(0);
    act(() => {
      hidden.mockReturnValue(true);
      document.dispatchEvent(new Event('visibilitychange'));
    });
    const before = calls('/files');
    act(() => {
      hidden.mockReturnValue(false);
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await advance(0);
    expect(calls('/files')).toBe(before + 1);
  });

  it('実行再確認: 未完了の復元を周期・復帰で重ねず、失敗後に再試行する', async () => {
    let fail!: () => void;
    const restore = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise((_, reject) => {
            fail = () => reject(new Error('復元失敗'));
          }),
      )
      .mockResolvedValue(null);
    renderHook(() => useExecutionStateRecheck({ enabled: true, restore }));
    await advance(5000);
    await setHidden(true);
    await advance(20_000);
    await setHidden(false);
    await advance(5000);
    expect(restore).toHaveBeenCalledTimes(1);
    await act(async () => fail());
    await advance(5000);
    expect(restore).toHaveBeenCalledTimes(2);
  });

  it.each([false, true])(
    'CI保留: 未完了の取得を重ねず、失敗=%s の後も再試行する',
    async (fails) => {
      let finish!: () => void;
      fetchMock.mockImplementationOnce(
        () =>
          new Promise((resolve, reject) => {
            finish = () => (fails ? reject(new Error('取得失敗')) : resolve(respond('/tasks/1')));
          }),
      );
      render(<CiRepairHoldBanner taskId={1} hold={{ repairTaskId: 2 }} />);
      await advance(10_000);
      await setHidden(true);
      await setHidden(false);
      await advance(50_000);
      expect(calls('/tasks/1')).toBe(1);
      await act(async () => finish());
      await advance(9999);
      expect(calls('/tasks/1')).toBe(1);
      await advance(1);
      expect(calls('/tasks/1')).toBe(2);
    },
  );

  it('プレビュー: 状態取得中に復帰しても重ねず、次の周期で再確認する', async () => {
    let finish!: () => void;
    fetchMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = () => resolve(respond('/preview/status'));
        }),
    );
    const params = {
      taskId: 7,
      phase: 'starting' as const,
      requestIdRef: { current: 0 },
      setState: vi.fn(),
      fetchScreenshot: vi.fn(),
    };
    renderHook(() => useTaskPreviewPolling(params));
    await advance(2000);
    await setHidden(true);
    await setHidden(false);
    expect(calls('/preview/status')).toBe(1);
    await act(async () => finish());
    await advance(2000);
    expect(calls('/preview/status')).toBe(2);
  });

  it.each(['再開始', '対象変更'])('ポモドーロ: %s 時に新対象を直ちに確認する', async (mode) => {
    usePomodoroStore.setState({ _hasHydrated: true, isTimerRunning: true, taskId: 7 });
    render(<GlobalPomodoroWidget />);
    await advance(0);
    expect(calls('/tasks/7')).toBe(1);
    if (mode === '再開始') {
      act(() => usePomodoroStore.setState({ isTimerRunning: false, taskId: null }));
    }
    act(() => usePomodoroStore.setState({ isTimerRunning: true, taskId: 8 }));
    await advance(0);
    expect(calls('/tasks/8')).toBe(1);
    await advance(30_000);
    expect(calls('/tasks/7')).toBe(1);
    expect(calls('/tasks/8')).toBe(2);
  });
});

describe('hidden polling — excluded polls add no requests while hidden', () => {
  it('useExecutionPolling skips its 1 s poll while hidden and resumes after', async () => {
    executePoll.mockResolvedValue(undefined);
    const { result } = renderHook(() => useExecutionPolling(7));
    await act(async () => {
      await result.current.startPolling();
    });
    const visibleCount = executePoll.mock.calls.length;
    await advance(3000);
    expect(executePoll.mock.calls.length).toBeGreaterThan(visibleCount);

    await setHidden(true);
    const hiddenCount = executePoll.mock.calls.length;
    await advance(60_000);
    expect(executePoll.mock.calls.length).toBe(hiddenCount);

    await setHidden(false);
    await advance(1000);
    expect(executePoll.mock.calls.length).toBeGreaterThan(hiddenCount);
    act(() => result.current.stopPolling());
  });

  it('useWorkflowTracking stops its SSE-fallback poll while hidden', async () => {
    const refetch = vi.fn();
    renderHook(() =>
      useWorkflowTracking({
        taskId: 7,
        status: 'in_progress',
        isExecuting: false,
        fetchedStatus: 'in_progress',
        refetch,
      }),
    );
    act(() => connectionListener?.(false));
    await advance(3000);
    expect(refetch).toHaveBeenCalledTimes(1);

    await setHidden(true);
    expect(getAppHidden()).toBe(true);
    await advance(60_000);
    expect(refetch).toHaveBeenCalledTimes(1);
  });
});
