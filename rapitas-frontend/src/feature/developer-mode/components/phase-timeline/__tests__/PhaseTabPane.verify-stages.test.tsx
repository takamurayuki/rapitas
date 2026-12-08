/**
 * PhaseTabPane verify stages tests
 *
 * The task detail's execution record shows the post-verify stages of the latest
 * verifier run and does not say 完了 before they are over. The stored log of a
 * finished execution row is all the pane has otherwise.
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
const status = (executionStatus: string, verifyStages: unknown[], extra = {}) => ({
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
  it('shows the running stage and no completion', async () => {
    statuses = [status('running', [row('verification_gate', null)])];
    const { container } = pane();
    await screen.findByText(/verifyStage\.started/);
    expect(text(container)).toContain('verifyStage.verifierRunEnded');
    expect(text(container)).not.toContain('executionCompleted');
    expect(text(container)).not.toContain('verifyStage.done');
  });

  it('says no completion while no stage has arrived yet', async () => {
    statuses = [status('running', [])];
    const { container } = pane();
    await screen.findByText(/verifierRunEnded/);
    expect(text(container)).not.toContain('executionCompleted');
  });

  it('says no completion when the status cannot be read', async () => {
    statuses = [null];
    const { container } = pane();
    await screen.findByText(/verifierRunEnded/);
    await waitFor(() => expect(requested.some((u) => u.includes('/execution-status'))).toBe(true));
    expect(text(container)).not.toContain('executionCompleted');
  });

  it('keeps reading until the work ends, then says 完了 after the stages', async () => {
    statuses = [
      status('running', [row('pr_creation', null)]),
      status('completed', [row('pr_creation', 'passed')], { workflowStatus: 'verify_done' }),
    ];
    const { container } = pane();
    await screen.findByText(/verifyStage\.done/, undefined, { timeout: 8000 });
    const shown = text(container);
    expect(shown.indexOf('verifyStage.done')).toBeGreaterThan(
      shown.indexOf('verifyStage.endedDetail'),
    );
    expect(shown).toContain('verifyStage.awaitingCi');
  }, 15_000);

  it('names the stop instead of 完了', async () => {
    statuses = [status('completed', [row('verification_gate', 'failed', 'lint failed')])];
    const { container } = pane();
    await screen.findByText(/verifyStage\.stoppedAt/);
    expect(text(container)).not.toContain('verifyStage.done');
  });

  it('keeps the stored wording for a finished run with no stages', async () => {
    statuses = [status('completed', [])];
    pane();
    await screen.findByText(/executionCompleted/);
  });

  it('keeps the stored wording when the status belongs to another run', async () => {
    statuses = [status('running', [row('push', null)], { executionId: 99 })];
    const { container } = pane();
    await screen.findByText(/executionCompleted/);
    expect(text(container)).not.toContain('verifyStage.started');
  });

  it('asks for nothing outside the latest verifier run', async () => {
    statuses = [status('running', [])];
    render(<PhaseTabPane {...props} />);
    await screen.findByText(/executionCompleted/);
    expect(requested.some((u) => u.includes('/execution-status'))).toBe(false);
  });

  it('PhaseTimeline hands the verify tab its stages', async () => {
    statuses = [status('running', [row('base_sync', null)])];
    const { container } = render(<PhaseTimeline taskId={7} isRunning={false} liveLogs={[]} />);
    await screen.findByText(/verifyStage\.started/, undefined, { timeout: 5000 });
    expect(text(container)).not.toContain('executionCompleted');
  });
});
