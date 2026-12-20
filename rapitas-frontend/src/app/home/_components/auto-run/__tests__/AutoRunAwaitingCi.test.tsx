/**
 * AutoRunAwaitingCi.test
 *
 * The 「CI 待ち」 group lists at most three tasks and folds the rest into 「…」
 * so a long wait (the 2026-12-03 GitHub outage) cannot stretch the strip.
 */
import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';

vi.mock('next-intl', () => ({
  useTranslations: (namespace?: string) => (key: string, params?: Record<string, unknown>) =>
    `${namespace}.${key}${params ? JSON.stringify(params) : ''}`,
}));

vi.mock('lucide-react', async (importOriginal) => {
  const { buildLucideMock } = await import('@/__tests__/helpers/lucide-react-mock');
  return buildLucideMock(importOriginal);
});

const { AutoRunAwaitingCi } = await import('../AutoRunAwaitingCi');
const { AutoRunProgressStrip } = await import('../../AutoRunProgressStrip');

const entry = (taskId: number) => ({
  taskId,
  title: `task ${taskId}`,
  cause: 'verify_awaiting_required_merge',
  since: '2026-12-03T00:00:00.000Z',
});

describe('AutoRunAwaitingCi', () => {
  it.each([
    { count: 1, links: 1, more: 0 },
    { count: 3, links: 3, more: 0 },
    { count: 4, links: 3, more: 1 },
    { count: 6, links: 3, more: 3 },
  ])('shows $links of $count tasks and folds $more', ({ count, links, more }) => {
    const entries = Array.from({ length: count }, (_, i) => entry(10 + i));
    render(<AutoRunAwaitingCi entries={entries} />);

    expect(screen.getAllByRole('link')).toHaveLength(links);
    const folded = screen.queryByTestId('auto-run-awaiting-ci-more');
    if (more === 0) {
      expect(folded).toBeNull();
      return;
    }
    expect(folded?.textContent).toBe('…');
    expect(folded?.getAttribute('aria-label')).toBe(`autoRun.awaitingCi.more{"count":${more}}`);
    // The folded tasks stay reachable by hover: every hidden id is in the title.
    for (const e of entries.slice(3)) {
      expect(folded?.getAttribute('title')).toContain(`#${e.taskId} ${e.title}`);
    }
  });

  it('shows the first three in the order given', () => {
    render(<AutoRunAwaitingCi entries={[entry(5), entry(9), entry(7), entry(8)]} />);
    expect(screen.getAllByRole('link').map((l) => l.textContent)).toEqual(['#5', '#9', '#7']);
  });
});

describe('AutoRunAwaitingCi — merge held by auto-run off', () => {
  const held = (taskId: number) => ({ ...entry(taskId), autoRunOff: true });

  it('shows a held merge under the merge-wait group', () => {
    render(
      <AutoRunProgressStrip
        status="idle"
        currentTask={null}
        remainingCount={3}
        startedAt={null}
        awaitingCi={[entry(7), held(8)]}
      />,
    );
    const ci = screen.getByTestId('auto-run-awaiting-ci');
    const merge = screen.getByTestId('auto-run-merge-held');
    expect(ci.textContent).toBe('autoRun.awaitingCi.label#7');
    expect(merge.textContent).toBe('autoRun.mergeHeld.label#8');
    // Same icon and colors as the CI wait, never amber.
    expect(merge.className).toBe(ci.className);
    expect(merge.querySelector('[data-testid="ClockArrowUp-icon"]')).toBeTruthy();
    expect(merge.outerHTML).not.toContain('amber');
    expect(ci.compareDocumentPosition(merge) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('shows only the merge-wait group when every wait is a stop', () => {
    render(<AutoRunAwaitingCi entries={[held(8)]} />);
    expect(screen.queryByTestId('auto-run-awaiting-ci')).toBeNull();
    expect(screen.getByTestId('auto-run-merge-held')).toBeTruthy();
  });

  it('folds each group after three', () => {
    render(<AutoRunAwaitingCi entries={[1, 2, 3].map(entry).concat([4, 5, 6, 7].map(held))} />);
    expect(screen.queryByTestId('auto-run-awaiting-ci-more')).toBeNull();
    expect(screen.getByTestId('auto-run-merge-held-more').textContent).toBe('…');
    expect(screen.getAllByRole('link')).toHaveLength(6);
  });
});
