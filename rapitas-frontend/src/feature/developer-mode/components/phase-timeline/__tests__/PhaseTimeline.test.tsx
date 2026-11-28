/**
 * PhaseTimeline tests
 *
 * Verifies task #785's top-level contract: the newly-added implement phase
 * renders as a section (no separate phase rail/tabs — the operator-approved
 * design explicitly rejected those), and a task with no phase data falls
 * back to the flat log list instead of rendering nothing.
 */
import { act, render, screen, waitFor } from '@testing-library/react';
import { PhaseTimeline } from '../PhaseTimeline';
import { usePhaseFocusStore } from '../phase-focus-store';

vi.mock('next-intl', () => ({
  useTranslations: () => (key: string, params?: Record<string, unknown>) =>
    params ? `${key}:${JSON.stringify(params)}` : key,
}));
vi.mock('@/utils/api', () => ({ API_BASE_URL: 'http://test:3001' }));

const mockFetch = vi.fn();

function jsonResponse(body: unknown) {
  return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });
}

function iterationFixture(overrides: Record<string, unknown> = {}) {
  return {
    iterationNumber: 1,
    executionIds: [1],
    startedAt: '2026-08-30T00:00:00.000Z',
    completedAt: '2026-08-30T00:01:00.000Z',
    status: 'completed',
    logLineCount: 5,
    boundaryUncertain: false,
    summary: {
      status: 'completed',
      durationMs: 60000,
      logLineCount: 5,
      testPass: null,
      testFail: null,
    },
    ...overrides,
  };
}

describe('PhaseTimeline', () => {
  beforeEach(() => {
    mockFetch.mockReset();
    vi.stubGlobal('fetch', mockFetch);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('discovers a planner starting between phases while the parent remains idle', async () => {
    vi.useFakeTimers();
    let plannerStarted = false;
    mockFetch.mockImplementation((url: string) =>
      jsonResponse(
        url.includes('phase-timeline')
          ? {
              success: true,
              workflowMode: 'standard',
              taskStatus: 'in-progress',
              phases: plannerStarted
                ? [{ phaseType: 'plan', iterations: [iterationFixture({ status: 'running' })] }]
                : [{ phaseType: 'research', iterations: [iterationFixture()] }],
            }
          : { success: true, logs: [{ logChunk: 'Planner started after research' }] },
      ),
    );
    const view = render(<PhaseTimeline taskId={9010} isRunning={false} liveLogs={[]} />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    plannerStarted = true;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(screen.getByRole('tab', { name: /plan/ })).toHaveAttribute('aria-selected', 'true');
    view.unmount();
  });

  it('polls a running plan even when the parent execution state is idle', async () => {
    vi.useFakeTimers();
    mockFetch.mockImplementation((url: string) =>
      jsonResponse(
        url.includes('phase-timeline')
          ? {
              success: true,
              workflowMode: 'standard',
              phases: [
                { phaseType: 'plan', iterations: [iterationFixture({ status: 'running' })] },
              ],
            }
          : { success: true, logs: [] },
      ),
    );
    const view = render(<PhaseTimeline taskId={9007} isRunning={false} liveLogs={[]} />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    const count = () =>
      mockFetch.mock.calls.filter(([url]) => url.includes('phase-timeline')).length;
    const before = count();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(count()).toBeGreaterThan(before);
    view.unmount();
  });

  it('renders phase TABS and auto-selects the running phase (#796 tab redesign)', async () => {
    mockFetch.mockReturnValue(
      jsonResponse({
        success: true,
        workflowMode: 'standard',
        phases: [
          { phaseType: 'research', iterations: [iterationFixture()] },
          { phaseType: 'implement', iterations: [iterationFixture()] },
          {
            phaseType: 'verify',
            iterations: [iterationFixture({ status: 'running', completedAt: null })],
          },
        ],
      }),
    );

    render(<PhaseTimeline taskId={785} isRunning liveLogs={[]} />);

    await waitFor(() => expect(screen.getAllByRole('button').length).toBeGreaterThan(0));

    // Tab strip exists with one tab per phase; the running phase (verify) is selected.
    expect(screen.getByRole('tablist')).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: /phaseLabel\.implement/ })).toBeInTheDocument();
    await waitFor(() =>
      expect(screen.getByRole('tab', { name: /phaseLabel\.verify/ })).toHaveAttribute(
        'aria-selected',
        'true',
      ),
    );
  });

  it('falls back to the flat log list when the task has no phase data', async () => {
    mockFetch.mockReturnValue(
      jsonResponse({ success: true, workflowMode: 'standard', phases: [] }),
    );

    render(
      <PhaseTimeline taskId={999} isRunning={false} liveLogs={['just a normal status line']} />,
    );

    await waitFor(() => expect(screen.getByText(/normal status line/)).toBeInTheDocument());
  });

  it('draws nothing for a task that has not been executed', async () => {
    // Reported 2026-10-23: the panel showed a spinner reading
    // "実行ログを待機中…" here, promising an arrival that was never coming.
    // It briefly became "まだ実行していません" instead, which the operator
    // then pointed out is self-evident — the execution button and the
    // instruction box are sitting right there. So: nothing. No spinner, and
    // no line of text restating what the surrounding panel already shows.
    mockFetch.mockReturnValue(
      jsonResponse({ success: true, workflowMode: 'standard', phases: [] }),
    );

    const { container } = render(<PhaseTimeline taskId={1000} isRunning={false} liveLogs={[]} />);

    await waitFor(() => expect(mockFetch).toHaveBeenCalled());
    await waitFor(() => expect(container).toBeEmptyDOMElement());
    expect(document.querySelector('.animate-spin')).toBeNull();
  });

  it('opens the implement tab on an outside request and does not auto-follow away', async () => {
    mockFetch.mockReturnValue(
      jsonResponse({
        success: true,
        workflowMode: 'standard',
        phases: [
          { phaseType: 'implement', iterations: [iterationFixture()] },
          {
            phaseType: 'verify',
            iterations: [iterationFixture({ status: 'running', completedAt: null })],
          },
        ],
      }),
    );
    const tab = (name: RegExp) => screen.getByRole('tab', { name });
    render(<PhaseTimeline taskId={1608} isRunning liveLogs={[]} />);
    await waitFor(() => expect(tab(/phaseLabel.verify/)).toHaveAttribute('aria-selected', 'true'));

    // Another task's request is left alone.
    act(() => usePhaseFocusStore.getState().requestImplement(1));
    expect(tab(/phaseLabel.verify/)).toHaveAttribute('aria-selected', 'true');
    expect(usePhaseFocusStore.getState().request).toEqual({ taskId: 1 });

    act(() => usePhaseFocusStore.getState().requestImplement(1608));

    expect(tab(/phaseLabel.implement/)).toHaveAttribute('aria-selected', 'true');
    expect(usePhaseFocusStore.getState().request).toBeNull();
  });
});
