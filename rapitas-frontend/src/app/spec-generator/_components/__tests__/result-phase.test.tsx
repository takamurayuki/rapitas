/**
 * result-phase.test
 *
 * Pins the result screen: score 0 shows as 0 in red (never 95), and the
 * order is score band -> generated files -> save action (chosen mock 2).
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import type { AppProposal, GenerateResult } from '../../_types/types';

vi.mock('lucide-react', async (importOriginal) => {
  const { buildLucideMock } = await import('@/__tests__/helpers/lucide-react-mock');
  return buildLucideMock(importOriginal);
});
vi.mock('../setup-target-fields', () => ({ SetupTargetFields: () => null }));
vi.mock('../generation-history', () => ({ GenerationHistory: () => null }));

// The page reads everything from useWizard; the test feeds it a result-phase state.
const wizardState = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
vi.mock('../../_hooks/useWizard', () => ({ useWizard: () => wizardState.current }));

const { ResultPhase } = await import('../result-phase');
const { default: ClaudeMdGeneratorPage } = await import('../../page');
const { useThemeSetup } = await import('../../_hooks/useThemeSetup');

afterEach(() => vi.restoreAllMocks());

/** Builds a minimal valid result with the given score. */
function makeResult(score: number): GenerateResult {
  return { tech_rationale: '', score, requirements: '# req', claude_md: '# guide' };
}

function renderResult(result: GenerateResult | null) {
  return render(
    <ResultPhase
      topRef={{ current: null }}
      t={(key: string) => key}
      pickedProp={null}
      result={result}
      setupPhase="idle"
      agentTargetId="claude"
      onSetAgentTarget={vi.fn()}
      categoryId={null}
      onSetCategoryId={vi.fn()}
      basePath=""
      onSetBasePath={vi.fn()}
      createdThemePath={null}
      setupError={null}
      onRestart={vi.fn()}
      onCreateTheme={vi.fn()}
      onResetSetup={vi.fn()}
    />,
  );
}

function ring(): SVGSVGElement {
  const svg = screen.getByText('/ 100').closest('svg');
  if (!svg) throw new Error('score ring not found');
  return svg as unknown as SVGSVGElement;
}

function valueText(): SVGTextElement {
  const el = Array.from(ring().querySelectorAll('text')).find((x) => x.textContent !== '/ 100');
  if (!el) throw new Error('score value not found');
  return el;
}

function arc(): Element {
  const el = Array.from(ring().querySelectorAll('circle')).find(
    (c) => !c.getAttribute('class')?.includes('stroke-zinc'),
  );
  if (!el) throw new Error('score arc not found');
  return el;
}

describe('ResultPhase score', () => {
  it('renders score 0 as 0 and never as 95', () => {
    renderResult(makeResult(0));
    expect(valueText().textContent).toBe('0');
    expect(screen.queryByText('95')).toBeNull();
  });

  it('renders score 0 in red', () => {
    renderResult(makeResult(0));
    expect(valueText().getAttribute('class')).toContain('fill-red-600');
    expect(arc().getAttribute('class')).toContain('stroke-red-600');
  });

  it('renders score 100 in green', () => {
    renderResult(makeResult(100));
    expect(valueText().textContent).toBe('100');
    expect(valueText().getAttribute('class')).toContain('fill-emerald-600');
  });

  it.each([
    [0, 'red'],
    [75, 'amber'],
    [90, 'emerald'],
    [100, 'emerald'],
  ])('点数の境界で色の意味が変わらない (%i)', (score, colour) => {
    renderResult(makeResult(score));
    expect(valueText().getAttribute('class')).toContain(`fill-${colour}-600`);
    expect(arc().getAttribute('class')).toContain(`stroke-${colour}-600`);
  });

  it('renders score 80 unchanged', () => {
    renderResult(makeResult(80));
    expect(valueText().textContent).toBe('80');
  });

  it('shows 0 when result is null', () => {
    renderResult(null);
    expect(valueText().textContent).toBe('0');
  });

  it('shows 0 when score is missing', () => {
    const missing = { tech_rationale: '', claude_md: '# guide' } as Partial<GenerateResult>;
    renderResult(missing as GenerateResult);
    expect(valueText().textContent).toBe('0');
  });
});

describe('ResultPhase layout', () => {
  it('orders score band, generated files, then save action in the DOM', () => {
    renderResult(makeResult(0));
    const band = ring();
    const files = screen.getByRole('button', { name: 'tabRequirements' });
    const save = screen.getByRole('button', { name: 'createTheme' });
    const following = Node.DOCUMENT_POSITION_FOLLOWING;
    expect(band.compareDocumentPosition(files) & following).toBeTruthy();
    expect(files.compareDocumentPosition(save) & following).toBeTruthy();
  });
});

describe('ClaudeMdGeneratorPage production entry', () => {
  it('renders score 0 as 0 through page.tsx in the result phase', () => {
    wizardState.current = {
      phase: 'result',
      topRef: { current: null },
      t: (key: string) => key,
      pickedProp: null,
      result: makeResult(0),
      setupPhase: 'idle',
      agentTargetId: 'claude',
      categoryId: null,
      basePath: '',
      createdThemePath: null,
      setupError: null,
      history: [],
      setAgentTargetId: vi.fn(),
      setCategoryId: vi.fn(),
      setBasePath: vi.fn(),
      handleRestart: vi.fn(),
      handleCreateTheme: vi.fn(),
      handleResetSetup: vi.fn(),
      selectGeneration: vi.fn(),
    };
    render(<ClaudeMdGeneratorPage />);
    expect(valueText().textContent).toBe('0');
    expect(valueText().getAttribute('class')).toContain('fill-red-600');
    expect(screen.queryByText('95')).toBeNull();
    const files = screen.getByRole('button', { name: 'tabRequirements' });
    const save = screen.getByRole('button', { name: 'createTheme' });
    const following = Node.DOCUMENT_POSITION_FOLLOWING;
    expect(ring().compareDocumentPosition(files) & following).toBeTruthy();
    expect(files.compareDocumentPosition(save) & following).toBeTruthy();
  });
});

const translate = (key: string) => key;

/** ResultPhase driven by the real setup hook, so clicks reach the real request. */
function Wired() {
  const setup = useThemeSetup(translate);
  return (
    <ResultPhase
      {...setup}
      topRef={{ current: null }}
      t={translate}
      pickedProp={{ name: 'app', tagline: 'tag' } as AppProposal}
      result={makeResult(80)}
      onSetAgentTarget={setup.setAgentTargetId}
      onSetCategoryId={setup.setCategoryId}
      onSetBasePath={setup.setBasePath}
      onRestart={vi.fn()}
      onCreateTheme={(createRepository) =>
        setup.createTheme(
          { name: 'app', tagline: 'tag' } as AppProposal,
          makeResult(80),
          createRepository,
        )
      }
      onResetSetup={setup.resetSetup}
    />
  );
}

/** The whole success line: the translation key (identity translator) followed by the URL. */
const CREATED_LINE = 'repositoryCreatedhttps://github.com/me/app';

const respond = (repository?: Record<string, unknown>) =>
  vi.spyOn(globalThis, 'fetch').mockImplementation(
    async () =>
      new Response(JSON.stringify({ success: true, projectPath: 'D:/work/app', repository }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
  );

const choice = () => screen.getByRole('checkbox', { name: 'createRepositoryLabel' });
const createButton = () => screen.getByRole('button', { name: 'createTheme' });
const click = (element: HTMLElement) =>
  act(async () => {
    fireEvent.click(element);
  });

describe('ResultPhase private repository option', () => {
  it('初期は未選択で、選んだときだけ送信に指定が入る', async () => {
    const fetchSpy = respond();
    render(<Wired />);
    expect((choice() as HTMLInputElement).checked).toBe(false);
    await click(createButton());

    await click(screen.getByRole('button', { name: 'createAnother' }));
    await click(choice());
    await click(createButton());

    const bodies = fetchSpy.mock.calls.map(([, init]) => JSON.parse(String(init!.body)));
    expect(bodies[0]).not.toHaveProperty('createRepository');
    expect(bodies[1].createRepository).toBe(true);
  });

  it('作成後の再試行では未選択に戻り前の結果を消す', async () => {
    respond({ status: 'created', url: 'https://github.com/me/app' });
    render(<Wired />);
    await click(choice());
    await click(createButton());
    expect(screen.getByText(CREATED_LINE)).toBeTruthy();

    await click(screen.getByRole('button', { name: 'createAnother' }));

    expect((choice() as HTMLInputElement).checked).toBe(false);
    expect(screen.queryByText(CREATED_LINE)).toBeNull();
  });

  it.each([
    [
      { status: 'created', url: 'https://github.com/me/app' },
      'repositoryCreatedhttps://github.com/me/app',
      'text-emerald-600',
    ],
    [{ status: 'exists', code: 'name_exists', reason: 'r' }, 'repositoryExists', 'text-amber-600'],
    [
      { status: 'failed', code: 'gh_unavailable', reason: 'r' },
      'repositoryFailedrepositoryReasonGhUnavailable',
      'text-red-600',
    ],
    [
      { status: 'failed', code: 'create_failed', reason: 'r', detail: 'boom' },
      'repositoryFailedrepositoryReasonCreateFailed (boom)',
      'text-red-600',
    ],
    [
      { status: 'leftover', code: 'push_failed', reason: 'r' },
      'repositoryReasonPushFailedrepositoryLeftover',
      'text-red-600',
    ],
  ])('成功は URL を、同名と失敗は理由を表示する %o', async (repository, text, color) => {
    respond(repository);
    render(<Wired />);
    await click(choice());
    await click(createButton());

    expect(screen.getByText(text).className).toContain(color);
  });

  it('shows no repository line when the option was not used', async () => {
    respond();
    render(<Wired />);
    await click(createButton());

    expect(screen.queryByText(/^repository/)).toBeNull();
  });

  it('right-aligns the create buttons as in the chosen mock', async () => {
    respond();
    render(<Wired />);
    expect(createButton().parentElement!.className).toContain('justify-end');
    await click(createButton());

    const another = screen.getByRole('button', { name: 'createAnother' });
    expect(another.parentElement!.className).toContain('justify-end');
  });

  it('テーマ作成の失敗の表示を保つ', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('timeout'));
    render(<Wired />);
    await click(createButton());

    // The hook's fallback message repeats the key, so the red heading is picked by class.
    const shown = screen.getAllByText('themeCreateError');
    expect(shown.some((e) => e.className.includes('text-red-600'))).toBe(true);
    await click(screen.getByRole('button', { name: 'retry' }));
    expect(createButton()).toBeTruthy();
  });

  it('page 経由で選択が渡り URL が表示される', async () => {
    const handleCreateTheme = vi.fn();
    const state = {
      phase: 'result',
      topRef: { current: null },
      t: translate,
      pickedProp: null,
      result: makeResult(80),
      setupPhase: 'idle',
      agentTargetId: 'claude',
      categoryId: null,
      basePath: '',
      createdThemePath: null,
      setupError: null,
      repositoryResult: null,
      history: [],
      handleCreateTheme,
    };
    wizardState.current = state;
    const { rerender } = render(<ClaudeMdGeneratorPage />);
    await click(choice());
    await click(createButton());
    expect(handleCreateTheme).toHaveBeenCalledWith(true);

    wizardState.current = {
      ...state,
      setupPhase: 'success',
      repositoryResult: { status: 'created', url: 'https://github.com/me/app' },
    };
    rerender(<ClaudeMdGeneratorPage />);
    expect(screen.getByText(CREATED_LINE)).toBeTruthy();
  });
});
