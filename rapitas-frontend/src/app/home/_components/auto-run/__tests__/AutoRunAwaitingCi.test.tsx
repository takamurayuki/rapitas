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

  it('sits on the right of the strip', () => {
    render(<AutoRunAwaitingCi entries={[entry(5)]} />);
    expect(screen.getByTestId('auto-run-awaiting-ci').className).toContain('ml-auto');
  });

  it('shows the first three in the order given', () => {
    render(<AutoRunAwaitingCi entries={[entry(5), entry(9), entry(7), entry(8)]} />);
    expect(screen.getAllByRole('link').map((l) => l.textContent)).toEqual(['#5', '#9', '#7']);
  });
});
