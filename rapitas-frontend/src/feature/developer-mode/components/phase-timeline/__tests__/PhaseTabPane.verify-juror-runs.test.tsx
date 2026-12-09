/**
 * PhaseTabPane verify juror runs tests
 *
 * A verify round also lists its diff-review juror runs, which start after the
 * verifier. The post-verify stages belong to the verifier's run, so that is the
 * run the pane asks about (task 1863, 2026-12-09: the stages and 完了 were
 * missing because the pane asked about the last juror).
 */
import { render, screen } from '@testing-library/react';
import { PhaseTabPane } from '../PhaseTabPane';
import type { PhaseIteration } from '../../../hooks/usePhaseTimeline';

vi.mock('next-intl', () => ({
  useTranslations: () => (key: string, params?: Record<string, unknown>) =>
    params ? `${key} ${Object.values(params).join(' ')}` : key,
}));
vi.mock('@/utils/api', () => ({ API_BASE_URL: 'http://test:3001' }));

const review = (seatId: string) => ({ seatId, model: 'm', verdict: 'pass', findings: 0 });
const iteration: PhaseIteration = {
  iterationNumber: 2,
  executionIds: [11609, 11613, 11614],
  runs: [
    { executionId: 11609 },
    { executionId: 11613, review: review('reviewer-1') },
    { executionId: 11614, review: review('reviewer-2') },
  ],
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

const requested: string[] = [];
const json = (body: unknown) => ({ ok: true, json: async () => body });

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
      // The server proves only the run it is asked about.
      const asked = Number(new URL(url).searchParams.get('verifyExecutionId'));
      const proven = asked === 11609;
      return json({
        executionStatus: 'completed',
        executionId: 11614,
        sessionMode: 'workflow-verifier',
        workflowStatus: 'completed',
        verifyCompletion: {
          executionId: asked,
          state: proven ? 'done' : 'checking',
          live: false,
          readable: true,
          stop: null,
        },
        verifyStages: proven
          ? [
              {
                stage: 'diff_review',
                stageRunId: 'diff_review-1',
                startedAt: '2026-12-09T00:00:00.000Z',
                result: 'passed',
                durationMs: 2000,
                reason: null,
              },
            ]
          : [],
      });
    }
    return json({
      success: true,
      logs: ['Starting execution', '[Result: completed (12.0s)]'].map((logChunk) => ({ logChunk })),
    });
  });
});
afterEach(() => vi.unstubAllGlobals());

describe('a verify round that also lists juror runs', () => {
  it('asks about the verifier run and shows its diff review, without 完了', async () => {
    const { container } = render(<PhaseTabPane {...props} verifyTaskId={7} />);
    await screen.findByText(/verifyStage\.endedDetail/, undefined, { timeout: 5000 });
    expect(container.textContent).not.toContain('verifyStage.done');
    expect(requested.some((u) => u.includes('verifyExecutionId=11609'))).toBe(true);
    expect(requested.some((u) => u.includes('verifyExecutionId=11614'))).toBe(false);
  });

  // User report, 2026-12-09: 実行完了 stood above the review, and the jurors read 2/3 and 3/3.
  it('numbers the jurors among themselves and ends with 実行完了', async () => {
    const { container } = render(<PhaseTabPane {...props} verifyTaskId={7} />);
    await screen.findByText(/verifyStage\.endedDetail/, undefined, { timeout: 5000 });
    const shown = container.textContent ?? '';
    const at = (text: string) => shown.indexOf(text);
    expect(at('reviewRunDivider 1 2 reviewer-1')).toBeGreaterThan(-1);
    expect(at('reviewRunDivider 2 2 reviewer-2')).toBeGreaterThan(-1);
    expect(at('verifyStage.started')).toBeGreaterThan(-1);
    expect(at('verifyStage.started')).toBeLessThan(at('reviewRunDivider 1 2'));
    expect(at('reviewRunDivider 2 2')).toBeLessThan(at('verifyStage.endedDetail'));
    expect(shown.lastIndexOf('executionCompleted')).toBeGreaterThan(at('verifyStage.endedDetail'));
  });

  it('a round without run labels still asks about its latest run', async () => {
    const plain = { ...iteration, runs: undefined };
    render(<PhaseTabPane {...props} iteration={plain} verifyTaskId={7} />);
    await screen.findByText(/executionCompleted/);
    await vi.waitFor(() =>
      expect(requested.some((u) => u.includes('verifyExecutionId=11614'))).toBe(true),
    );
  });
});
