/**
 * PhaseTabPane verify stages tests
 *
 * The task detail's execution record shows the post-verify stages of a verifier
 * run and says 完了 only when the server's verdict proves that very run.
 */
import { render, screen, waitFor } from '@testing-library/react';
import { PhaseTabPane } from '../PhaseTabPane';
import { PhaseTimeline } from '../PhaseTimeline';
import type { PhaseIteration } from '../../../hooks/usePhaseTimeline';

vi.mock('next-intl', () => ({
  useTranslations: () => (key: string, params?: Record<string, unknown>) =>
    params ? `${key} ${Object.values(params).join(' ')}` : key,
}));
vi.mock('@/utils/api', () => ({ API_BASE_URL: 'http://test:3001' }));

const iteration: PhaseIteration = {
  iterationNumber: 1,
  executionIds: [42],
  startedAt: null,
  completedAt: null,
  status: 'completed',
  logLineCount: 2,
  boundaryUncertain: false,
  summary: {
    status: 'completed',
    durationMs: null,
    logLineCount: 2,
    testPass: null,
    testFail: null,
  },
};
const props = {
  iteration,
  filterWarnOnly: false,
  searchQuery: '',
  searchOpts: { caseSensitive: false, wholeWord: false, useRegex: false },
  activeMatchIndex: 0,
  isLive: false,
  liveLogLines: null,
};

const row = (stage: string, result: string | null, reason: string | null = null) => ({
  stage,
  stageRunId: `${stage}-1`,
  startedAt: '2026-12-08T00:00:00.000Z',
  result,
  durationMs: result ? 2000 : null,
  reason,
});
const verdict = (state: string, extra = {}) => ({
  executionId: 42,
  state,
  live: false,
  readable: true,
  stop: null,
  ...extra,
});
const status = (executionStatus: string, verifyStages: unknown[], extra = {}) => ({
  verifyCompletion: verdict('checking', { live: executionStatus === 'running' }),
  executionStatus,
  executionId: 42,
  sessionMode: 'workflow-verifier',
  workflowStatus: 'completed',
  verifyStages,
  ...extra,
});

const json = (body: unknown) => ({ ok: true, json: async () => body });
let statuses: unknown[] = [];
const requested: string[] = [];

beforeEach(() => {
  requested.length = 0;
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  vi.stubGlobal('fetch', async (url: string) => {
    requested.push(url);
    if (url.includes('/execution-status')) {
      const next = statuses.length > 1 ? statuses.shift() : statuses[0];
      if (!next) throw new Error('offline');
      return json(next);
    }
    if (url.includes('/phase-timeline')) {
      return json({
        success: true,
        workflowMode: 'standard',
        plannedMode: 'standard',
        taskStatus: 'in-progress',
        phases: [{ phaseType: 'verify', iterations: [iteration] }],
      });
    }
    return json({
      success: true,
      logs: ['Starting execution', '[Result: completed (12.0s)]'].map((logChunk) => ({
        logChunk,
      })),
    });
  });
});
afterEach(() => vi.unstubAllGlobals());

const text = (container: HTMLElement) => container.textContent ?? '';
const pane = () => render(<PhaseTabPane {...props} verifyTaskId={7} />);

describe('execution record of the latest verifier run', () => {
  // The verify tab shows the verifier and the diff review only (user request, 2026-12-09).
  it('shows the running diff review and no completion', async () => {
    statuses = [status('running', [row('diff_review', null)])];
    const { container } = pane();
    await screen.findByText(/verifyStage\.started/);
    // 実行完了 waits for the review's result (user request, 2026-12-09).
    expect(text(container)).not.toContain('executionCompleted');
    expect(text(container)).not.toContain('verifyStage.heading');
    expect(text(container)).not.toContain('verifyStage.done');
  });

  it('does not show a stage after the diff review', async () => {
    statuses = [status('running', [row('diff_review', 'passed'), row('verification_gate', null)])];
    const { container } = pane();
    await screen.findByText(/verifyStage\.endedDetail/);
    await new Promise((resolve) => setTimeout(resolve, 50));
    // Exactly the review's start and end; the gate that follows adds no line.
    expect(text(container).split('verifyStage.started').length - 1).toBe(1);
    expect(text(container).split('verifyStage.endedDetail').length - 1).toBe(1);
    expect(text(container).indexOf('executionCompleted - 12.0s')).toBeGreaterThan(
      text(container).indexOf('verifyStage.endedDetail'),
    );
  });

  it('says no completion while no stage has arrived yet', async () => {
    statuses = [status('running', [])];
    const { container } = pane();
    await screen.findByText(/executionCompleted/);
    expect(text(container)).not.toContain('verifyStage.done');
  });

  it('does not say 完了前の検査中 while the verifier itself is still running', async () => {
    statuses = [status('running', [])];
    const { container } = pane();
    await screen.findByText(/executionCompleted/);
    await waitFor(() => expect(requested.some((u) => u.includes('/execution-status'))).toBe(true));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(text(container)).not.toContain('verifyStage.checking');
  });

  // 完了前の検査中 is work after the verify phase; the task card says it, not this log.
  it('does not say 完了前の検査中 once the verifier has ended and nothing is proven', async () => {
    statuses = [status('completed', [])];
    const { container } = pane();
    await screen.findByText(/executionCompleted/);
    await waitFor(() => expect(requested.some((u) => u.includes('/execution-status'))).toBe(true));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(text(container)).not.toContain('verifyStage.checking');
    expect(text(container)).not.toContain('verifyStage.done');
  });

  it('says no completion when the status cannot be read', async () => {
    statuses = [null];
    const { container } = pane();
    await screen.findByText(/executionCompleted/);
    await waitFor(() => expect(requested.some((u) => u.includes('/execution-status'))).toBe(true));
    expect(text(container)).not.toContain('verifyStage.done');
  });

  it('keeps reading until the work ends, and adds neither 完了 nor the wait for CI', async () => {
    statuses = [
      status('running', [row('diff_review', null)]),
      status('completed', [row('diff_review', 'passed'), row('pr_creation', 'passed')], {
        workflowStatus: 'verify_done',
        verifyCompletion: verdict('done'),
      }),
    ];
    const { container } = pane();
    await screen.findByText(/verifyStage\.endedDetail/, undefined, { timeout: 8000 });
    const shown = text(container);
    expect(shown.split('verifyStage.endedDetail').length - 1).toBe(1);
    expect(shown).not.toContain('verifyStage.done');
    expect(shown).not.toContain('verifyStage.awaitingCi');
  }, 15_000);

  it('a failed diff review shows its result, not a stop sentence nor 完了', async () => {
    const stop = { stage: 'diff_review', result: 'failed', reason: 'missing test' };
    statuses = [
      status('completed', [row('diff_review', 'failed', 'missing test')], {
        verifyCompletion: verdict('stopped', { stop }),
      }),
    ];
    const { container } = pane();
    await screen.findByText(/verifyStage\.endedDetail/);
    expect(text(container)).not.toContain('verifyStage.stoppedAt');
    expect(text(container)).not.toContain('verifyStage.done');
  });

  it('a stop at a later stage adds no line', async () => {
    const stop = { stage: 'verification_gate', result: 'failed', reason: 'lint failed' };
    statuses = [
      status('completed', [row('verification_gate', 'failed', 'lint failed')], {
        verifyCompletion: verdict('stopped', { stop }),
      }),
    ];
    const { container } = pane();
    await screen.findByText(/executionCompleted/);
    await waitFor(() => expect(requested.some((u) => u.includes('/execution-status'))).toBe(true));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(text(container)).not.toContain('verifyStage.');
  });

  it('a finished run with no stages is not called 完了', async () => {
    statuses = [status('completed', [])];
    const { container } = pane();
    await screen.findByText(/executionCompleted/);
    await waitFor(() => expect(requested.some((u) => u.includes('/execution-status'))).toBe(true));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(text(container)).not.toContain('verifyStage.done');
  });

  it('a verdict about another run proves nothing', async () => {
    statuses = [
      status('completed', [row('push', 'passed')], {
        executionId: 99,
        verifyCompletion: verdict('done', { executionId: 99 }),
      }),
    ];
    const { container } = pane();
    await screen.findByText(/executionCompleted/);
    await waitFor(() => expect(requested.some((u) => u.includes('/execution-status'))).toBe(true));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(text(container)).not.toContain('verifyStage.done');
    expect(text(container)).not.toContain('verifyStage.started');
  });

  it('an older iteration uses the same verdict', async () => {
    // The task has moved on to run 99; the response still judges run 42.
    statuses = [
      status('running', [row('diff_review', 'passed')], {
        executionId: 99,
        verifyCompletion: verdict('done'),
      }),
    ];
    render(<PhaseTimeline taskId={7} isRunning={false} liveLogs={[]} />);
    await screen.findByText(/verifyStage\.endedDetail/, undefined, { timeout: 5000 });
    expect(requested.some((u) => u.includes('verifyExecutionId=42'))).toBe(true);
  });

  it('asks for nothing outside the latest verifier run', async () => {
    statuses = [status('running', [])];
    render(<PhaseTabPane {...props} />);
    await screen.findByText(/executionCompleted/);
    expect(requested.some((u) => u.includes('/execution-status'))).toBe(false);
  });

  it('PhaseTimeline hands the verify tab its stages', async () => {
    statuses = [status('running', [row('diff_review', null)])];
    const { container } = render(<PhaseTimeline taskId={7} isRunning={false} liveLogs={[]} />);
    await screen.findByText(/verifyStage\.started/, undefined, { timeout: 5000 });
    expect(text(container)).not.toContain('executionCompleted');
    expect(text(container)).not.toContain('verifyStage.done');
  });
});
