/**
 * PhaseTimeline awaiting-ci tests
 *
 * The execution log header says 「CI の結果待ち」 instead of 「進行中」 while the
 * task is parked for CI, and 「完了」 once it is merged. The response values are
 * the ones the phase-timeline route serves (phase-timeline.awaiting-ci.test.ts).
 */
import { render, screen } from '@testing-library/react';
import { PhaseTimeline } from '../PhaseTimeline';
import ja from '../../../../../../messages/fragments/ja/54-phaseTimeline.json';

vi.mock('next-intl', () => ({
  useTranslations: () => (key: string) => {
    const text = key
      .split('.')
      .reduce<unknown>((node, part) => (node as Record<string, unknown>)?.[part], ja.phaseTimeline);
    return typeof text === 'string' ? text : key;
  },
}));
vi.mock('@/utils/api', () => ({ API_BASE_URL: 'http://test:3001' }));

// A fresh taskId per case: usePhaseTimeline caches responses by taskId.
let taskId = 185000;

function renderTimeline(fields: Record<string, unknown>, status = 'completed') {
  const iteration = {
    iterationNumber: 1,
    executionIds: [1],
    startedAt: '2026-12-08T00:00:00.000Z',
    completedAt: null,
    status,
    logLineCount: 0,
    boundaryUncertain: false,
    summary: { status, durationMs: 1000, logLineCount: 0, testPass: null, testFail: null },
  };
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string) =>
      Promise.resolve({
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve(
            url.includes('phase-timeline')
              ? {
                  success: true,
                  workflowMode: 'standard',
                  phases: [{ phaseType: 'verify', iterations: [iteration] }],
                  ...fields,
                }
              : { success: true, logs: [] },
          ),
      }),
    ),
  );
  return render(<PhaseTimeline taskId={++taskId} isRunning={false} liveLogs={[]} />);
}

describe('PhaseTimeline header while CI runs', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('CI 待ちの見出しは CI の結果待ち', async () => {
    renderTimeline({ taskStatus: 'in-progress', awaitingCi: true });
    expect(await screen.findByText('CI の結果待ち')).toBeInTheDocument();
    expect(screen.queryByText('進行中')).toBeNull();
  });

  it('マージ後は完了', async () => {
    renderTimeline({ taskStatus: 'done', awaitingCi: false });
    expect(await screen.findByText('完了', { selector: 'span' })).toBeInTheDocument();
    expect(screen.queryByText('CI の結果待ち')).toBeNull();
  });

  it.each([
    ['CI 待ちでない', { taskStatus: 'in-progress', awaitingCi: false }, 'completed'],
    ['awaitingCi を返さない backend', { taskStatus: 'in-progress' }, 'completed'],
    ['担当が動いている', { taskStatus: 'in-progress', awaitingCi: true }, 'running'],
  ])('%s なら進行中のまま', async (_name, fields, status) => {
    renderTimeline(fields, status);
    expect(await screen.findByText('進行中')).toBeInTheDocument();
    expect(screen.queryByText('CI の結果待ち')).toBeNull();
  });
});
