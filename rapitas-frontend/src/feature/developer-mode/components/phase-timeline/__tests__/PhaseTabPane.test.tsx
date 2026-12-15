import { render, screen } from '@testing-library/react';
import { PhaseTabPane } from '../PhaseTabPane';
import type { PhaseIteration } from '../../../hooks/usePhaseTimeline';

// Embeds n/total so that dividers of different runs stay distinct strings
// (identical ones would be merged into one ×N entry).
vi.mock('next-intl', () => ({
  useTranslations: () => (key: string, params?: { n?: number; total?: number }) =>
    params?.n ? `${key} ${params.n}/${params.total}` : key,
}));
vi.mock('@/utils/api', () => ({ API_BASE_URL: 'http://test:3001' }));

const iteration: PhaseIteration = {
  iterationNumber: 1,
  executionIds: [42],
  startedAt: null,
  completedAt: null,
  status: 'running',
  logLineCount: 0,
  boundaryUncertain: false,
  summary: { status: 'running', durationMs: null, logLineCount: 0, testPass: null, testFail: null },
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
const response = (logs: string[]) => ({
  ok: true,
  json: async () => ({ success: true, logs: logs.map((logChunk) => ({ logChunk })) }),
});
beforeEach(() => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
});
afterEach(() => vi.unstubAllGlobals());

// Adjacent dividers render inside ONE element, so count occurrences in the text.
const dividers = (container: HTMLElement) =>
  container.textContent?.match(/runDivider \d+\/\d+/g) ?? [];

function renderRuns(runLogs: string[][], extra: Partial<PhaseIteration> = {}) {
  const fetch = vi.fn();
  runLogs.forEach((logs) => fetch.mockResolvedValueOnce(response(logs)));
  vi.stubGlobal('fetch', fetch);
  return render(
    <PhaseTabPane
      {...props}
      iteration={{
        ...iteration,
        status: 'completed',
        executionIds: runLogs.map((_, i) => i + 1),
        ...extra,
      }}
    />,
  );
}

it('loads new planning logs when the timeline grows without live SSE', async () => {
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(response([]))
    .mockResolvedValueOnce(response(['Planning persisted progress']));
  vi.stubGlobal('fetch', fetch);
  const view = render(<PhaseTabPane {...props} />);
  await screen.findByText('noLogsYet');
  view.rerender(<PhaseTabPane {...props} iteration={{ ...iteration, logLineCount: 1 }} />);
  await screen.findByText(/Planning persisted progress/);
  expect(fetch).toHaveBeenCalledTimes(2);
});

it('retries a failed read after a new timeline snapshot', async () => {
  const fetch = vi
    .fn()
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce(response(['Recovered planning log']));
  vi.stubGlobal('fetch', fetch);
  const view = render(<PhaseTabPane {...props} />);
  await screen.findByText('loadFailed');
  view.rerender(<PhaseTabPane {...props} iteration={{ ...iteration, logLineCount: 1 }} />);
  await screen.findByText(/Recovered planning log/);
  expect(screen.queryByText('loadFailed')).not.toBeInTheDocument();
});

// 2026-11-26: a verify round read "Model: gpt-6-astra" then two empty
// 「実行 2/3」「実行 3/3」. Those runs are diff-review jurors with no log lines;
// the divider now names them and shows the juror's verdict instead.
it('labels a diff-review juror run and shows its verdict instead of an empty run', async () => {
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(response(['verify log line']))
    .mockResolvedValueOnce(response([]));
  vi.stubGlobal('fetch', fetch);
  render(
    <PhaseTabPane
      {...props}
      iteration={{
        ...iteration,
        status: 'completed',
        executionIds: [1, 2],
        runs: [
          { executionId: 1 },
          {
            executionId: 2,
            review: { seatId: 'reviewer-1', model: 'gpt-6-astra', verdict: 'pass', findings: 1 },
          },
        ],
      }}
    />,
  );
  expect(await screen.findByText(/reviewRunDivider 1\/1/)).toBeTruthy();
  expect(screen.getByText(/reviewRunResult/)).toBeTruthy();
  expect(dividers(document.body)).toEqual([]);
});

it('adds no divider before a run whose lines are all removed from the view', async () => {
  const view = renderRuns([['alpha progress note'], ['', '   ', 'ok']]);
  await screen.findByText(/alpha progress note/);
  expect(dividers(view.container)).toEqual([]);
});

it('adds no divider before a run that has no log lines', async () => {
  const view = renderRuns([['alpha progress note'], []]);
  await screen.findByText(/alpha progress note/);
  expect(dividers(view.container)).toEqual([]);
});

it('keeps the original run numbers on the dividers of runs that have lines', async () => {
  const view = renderRuns([
    ['alpha progress note'],
    [],
    ['bravo progress note'],
    ['', 'ok'],
    ['charlie progress note'],
  ]);
  await screen.findByText(/charlie progress note/);
  expect(dividers(view.container)).toEqual(['runDivider 3/5', 'runDivider 5/5']);
});

it('numbers the first visible run by its own position when earlier runs are empty', async () => {
  const view = renderRuns([[], ['bravo progress note']]);
  await screen.findByText(/bravo progress note/);
  expect(dividers(view.container)).toEqual(['runDivider 2/2']);
});

it('shows the empty state when every run of a multi-run iteration is empty', async () => {
  const view = renderRuns([[], [], []], { modelName: 'some-model' });
  await screen.findByText('noLogsYet');
  expect(dividers(view.container)).toEqual([]);
});

it('keeps the heading of a juror run that has no log lines', async () => {
  const view = renderRuns([['alpha progress note'], []], {
    runs: [
      { executionId: 1 },
      { executionId: 2, review: { seatId: null, model: null, verdict: 'pass', findings: 0 } },
    ],
  });
  await screen.findByText(/reviewRunDivider 1\/1/);
  expect(view.container.textContent).toContain('reviewRunResult');
  expect(dividers(view.container)).toEqual([]);
});

it('puts the divider before live lines when the running run has nothing stored yet', async () => {
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(response(['alpha progress note']))
    .mockResolvedValueOnce(response([]));
  vi.stubGlobal('fetch', fetch);
  const view = render(
    <PhaseTabPane
      {...props}
      iteration={{ ...iteration, executionIds: [1, 2] }}
      isLive
      liveLogLines={['bravo live note']}
    />,
  );
  await screen.findByText(/alpha progress note/);
  const text = view.container.textContent ?? '';
  expect(dividers(view.container)).toEqual(['runDivider 2/2']);
  expect(text.indexOf('runDivider 2/2')).toBeLessThan(text.indexOf('bravo live note'));
});
