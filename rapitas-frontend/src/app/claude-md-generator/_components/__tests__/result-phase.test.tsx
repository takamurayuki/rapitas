/**
 * result-phase.test
 *
 * Pins the result screen: score 0 shows as 0 in red (never 95), and the
 * order is score band -> generated files -> save action (chosen mock 2).
 */
import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import type { GenerateResult } from '../../_types/types';

vi.mock('lucide-react', async (importOriginal) => {
  const { buildLucideMock } = await import('@/__tests__/helpers/lucide-react-mock');
  return buildLucideMock(importOriginal);
});
vi.mock('../setup-target-fields', () => ({ SetupTargetFields: () => null }));
vi.mock('../generation-history', () => ({ GenerationHistory: () => null }));

const { ResultPhase } = await import('../result-phase');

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
    (c) => c.getAttribute('stroke') !== 'var(--s3)',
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
    expect(valueText().getAttribute('fill')).toBe('var(--red)');
    expect(arc().getAttribute('stroke')).toBe('var(--red)');
  });

  it('renders score 100 in green', () => {
    renderResult(makeResult(100));
    expect(valueText().textContent).toBe('100');
    expect(valueText().getAttribute('fill')).toBe('var(--green)');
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
