/**
 * PhaseTimeline code-change tests
 *
 * The implement log's round bar splits its rounds into changed / unchanged /
 * unknown (kept out of the phase tab, where it took too much width), and rounds
 * that ended without a code change are dimmed in the round chips.
 */
import { render, screen } from '@testing-library/react';
import { PhaseTimeline } from '../PhaseTimeline';
import ja from '../../../../../../messages/fragments/ja/54-phaseTimeline.json';
import en from '../../../../../../messages/fragments/en/54-phaseTimeline.json';

vi.mock('next-intl', () => ({
  useTranslations: () => (key: string, params?: Record<string, unknown>) =>
    params ? `${key}:${JSON.stringify(params)}` : key,
}));
vi.mock('@/utils/api', () => ({ API_BASE_URL: 'http://test:3001' }));

type Round = { codeChange?: string; status?: string };

// A fresh taskId per case: usePhaseTimeline caches responses by taskId.
let taskId = 165700;

function renderRounds(rounds: Round[]) {
  const iterations = rounds.map((round, i) => ({
    iterationNumber: i + 1,
    executionIds: [i + 1],
    startedAt: '2026-12-01T00:00:00.000Z',
    completedAt: '2026-12-01T00:01:00.000Z',
    status: 'completed',
    logLineCount: 0,
    boundaryUncertain: false,
    summary: {
      status: 'completed',
      durationMs: 1000,
      logLineCount: 0,
      testPass: null,
      testFail: null,
    },
    ...round,
  }));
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
                  phases: [{ phaseType: 'implement', iterations }],
                }
              : { success: true, logs: [] },
          ),
      }),
    ),
  );
  return render(<PhaseTimeline taskId={++taskId} isRunning={false} liveLogs={[]} />);
}

// Chips exist only once the tab is selected, which happens in an effect after the
// data arrives; waiting for the tab alone raced under a loaded runner.
const implementTab = () =>
  screen.findByRole('tab', { name: /phaseLabel\.implement/, selected: true });
const count = (key: string, n: number) => `codeChange.${key}:{"count":${n}}`;
const bar = () => screen.queryByTestId('phase-iteration-bar');
const barText = () => bar()?.textContent ?? '';
const chip = (n: number) => screen.getByRole('button', { name: `iterationChip:{"n":${n}}` });

describe('PhaseTimeline code change split', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('shows changed, unchanged and unknown rounds as separate counts', async () => {
    renderRounds([
      { codeChange: 'changed' },
      { codeChange: 'unchanged' },
      { codeChange: 'unchanged' },
      { codeChange: 'unknown' },
    ]);
    const tab = await implementTab();
    expect(bar()).toHaveTextContent(count('changed', 1));
    expect(bar()).toHaveTextContent(count('unchanged', 2));
    expect(bar()).toHaveTextContent(count('unknown', 1));
    // The tab itself stays narrow.
    expect(tab).not.toHaveTextContent('codeChange.');
  });

  it('dims only the chips of rounds that ended without a code change', async () => {
    renderRounds([
      { codeChange: 'unchanged' },
      { codeChange: 'changed' },
      { codeChange: 'unknown' },
      { codeChange: 'unchanged' },
    ]);
    await implementTab();
    expect(chip(1)).toHaveClass('opacity-50');
    expect(chip(1)).toHaveAttribute('title', 'codeChange.unchangedHint');
    // The selected (latest) chip is dimmed too.
    expect(chip(4)).toHaveAttribute('aria-pressed', 'true');
    expect(chip(4)).toHaveClass('opacity-50');
    for (const n of [2, 3]) {
      expect(chip(n)).not.toHaveClass('opacity-50');
      expect(chip(n)).not.toHaveAttribute('title');
    }
  });

  it('neither counts nor dims a round that is still running', async () => {
    renderRounds([{ codeChange: 'changed' }, { codeChange: 'unchanged', status: 'running' }]);
    await implementTab();
    expect(bar()).toHaveTextContent(count('changed', 1));
    expect(bar()).toHaveTextContent(count('unchanged', 0));
    expect(chip(2)).not.toHaveClass('opacity-50');
  });

  it('shows the split for a single round, hiding a zero unknown count', async () => {
    renderRounds([{ codeChange: 'unchanged' }]);
    await implementTab();
    expect(bar()).toHaveTextContent(count('changed', 0));
    expect(bar()).toHaveTextContent(count('unchanged', 1));
    expect(barText()).not.toContain('codeChange.unknown');
    expect(screen.queryByRole('button', { name: /iterationChip/ })).toBeNull();
  });

  it('shows no split and dims nothing when the backend sends no codeChange', async () => {
    renderRounds([{}, {}]);
    await implementTab();
    expect(barText()).not.toContain('codeChange.');
    expect(chip(1)).not.toHaveClass('opacity-50');
    expect(chip(2)).not.toHaveClass('opacity-50');
  });

  it('shows no split while the only round is still running', async () => {
    renderRounds([{ codeChange: 'unknown', status: 'running' }]);
    await implementTab();
    expect(barText()).not.toContain('codeChange.');
  });

  it.each([
    ['ja', ja],
    ['en', en],
  ])('defines the code change messages in %s', (_locale, messages) => {
    const keys = messages.phaseTimeline.codeChange;
    for (const key of ['changed', 'unchanged', 'unknown'] as const) {
      expect(keys[key]).toContain('{count}');
    }
    expect(keys.unchangedHint).toBeTruthy();
  });
});
