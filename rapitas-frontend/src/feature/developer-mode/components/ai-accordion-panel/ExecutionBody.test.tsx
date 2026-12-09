import { render, screen } from '@testing-library/react';
import { ExecutionBody, type ExecutionBodyProps } from './ExecutionBody';

vi.mock('next-intl', () => ({ useTranslations: () => (key: string) => key }));
vi.mock('./idle-execution-form', () => ({ IdleExecutionForm: () => null }));
vi.mock('@/utils/api', () => ({ API_BASE_URL: 'http://test:3001' }));

const base: ExecutionBodyProps = {
  taskId: 894,
  isRunning: false,
  isCompleted: false,
  isCancelled: false,
  isFailed: false,
  isInterrupted: false,
  isExecuting: false,
  logs: [],
  showLogs: true,
  logViewerStatus: 'idle',
  isSseConnected: false,
  executionError: null,
  hasQuestion: false,
  question: '',
  userResponse: '',
  isSendingResponse: false,
  onSetUserResponse: vi.fn(),
  onSendResponse: vi.fn(),
  hasSubtasks: false,
  branchName: '',
  baseBranch: '',
  baseBranches: [],
  isGeneratingBranchName: false,
  onSetBranchName: vi.fn(),
  onSetBaseBranch: vi.fn(),
  onGenerateBranchName: vi.fn(),
};

afterEach(() => vi.unstubAllGlobals());

it.each(['idle', 'isRunning', 'isCompleted', 'isCancelled', 'isInterrupted', 'isFailed'] as const)(
  'loads saved planning output with empty live logs when %s',
  async (flag) => {
    const fetchMock = vi.fn(async (url: string) => ({
      ok: true,
      status: 200,
      json: async () =>
        url.includes('phase-timeline')
          ? {
              success: true,
              workflowMode: 'standard',
              taskStatus: 'in-progress',
              phases: [
                {
                  phaseType: 'plan',
                  iterations: [
                    {
                      iterationNumber: 1,
                      executionIds: [3865],
                      startedAt: null,
                      completedAt: null,
                      status: 'completed',
                      logLineCount: 1,
                      boundaryUncertain: false,
                      summary: {
                        status: 'completed',
                        durationMs: null,
                        logLineCount: 1,
                        testPass: null,
                        testFail: null,
                      },
                    },
                  ],
                },
              ],
            }
          : { success: true, logs: [{ logChunk: 'Saved planning execution output' }] },
    }));
    vi.stubGlobal('fetch', fetchMock);
    render(<ExecutionBody {...base} {...(flag === 'idle' ? {} : { [flag]: true })} />);
    expect(await screen.findByText(/Saved planning execution output/)).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining('/executions/3865/logs'));
  },
);

it('respects hidden logs after completion', () => {
  const fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
  render(<ExecutionBody {...base} isCompleted showLogs={false} />);
  expect(fetchMock).not.toHaveBeenCalled();
});

// 2026-11-29: the post-completion instruction box and its run button were
// removed — follow-up work is filed as a task instead.
it('shows no follow-up instruction box or run button after completion', () => {
  vi.stubGlobal('fetch', vi.fn());
  const { container } = render(<ExecutionBody {...base} isCompleted showLogs={false} />);
  expect(container.querySelector('textarea')).toBeNull();
  expect(container.querySelector('button')).toBeNull();
});

it('shows the plan deviation timeline after completion (task #1218)', async () => {
  const fetchMock = vi.fn(async (url: string) => ({
    ok: true,
    status: 200,
    json: async () =>
      url.includes('deviation-timeline')
        ? {
            status: 'ambiguous',
            entries: [],
            counts: null,
            byKind: null,
            warnings: [],
            planHash: null,
            executionId: null,
          }
        : { success: true, phases: [] },
  }));
  vi.stubGlobal('fetch', fetchMock);
  render(<ExecutionBody {...base} isCompleted />);
  expect(await screen.findByText('ambiguous')).toBeInTheDocument();
  expect(fetchMock).toHaveBeenCalledWith('http://test:3001/workflow/tasks/894/deviation-timeline');
});

// 2026-12-07 (asked): the error sat above the log as one clamped 10px line.
// 2026-12-09 (asked): it is a row of the log itself, not a separate box.
it('shows a failed execution error as a row of the execution log', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        success: true,
        workflowMode: 'standard',
        taskStatus: 'in-progress',
        phases: [{ phaseType: 'verify', iterations: [] }],
      }),
    })),
  );
  const { container } = render(
    <ExecutionBody {...base} isFailed executionError="Phase failed: timeout" />,
  );
  const row = await screen.findByText('Phase failed: timeout');
  expect(row.closest('.rounded-lg.border-zinc-700')).not.toBeNull();
  expect(screen.queryByTestId('execution-error-card')).toBeNull();
  expect(container.querySelector('p.line-clamp-2')).toBeNull();
});

it('still shows the error card when the logs are hidden', () => {
  vi.stubGlobal('fetch', vi.fn());
  render(<ExecutionBody {...base} isFailed showLogs={false} executionError="Manually stopped" />);
  expect(screen.getByTestId('execution-error-card').textContent).toContain('Manually stopped');
});
