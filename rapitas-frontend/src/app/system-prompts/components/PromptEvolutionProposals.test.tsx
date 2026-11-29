/**
 * PromptEvolutionProposals.test
 *
 * A review-viewpoint wording candidate (task 1586) shows its viewpoint name and
 * no shadow comparison; a role candidate is shown as before.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { PromptEvolutionProposals } from './PromptEvolutionProposals';

vi.mock('next-intl', () => ({
  useTranslations: () => (key: string, values?: { role?: string }) =>
    values?.role ? `${key}:${values.role}` : key,
}));

vi.mock('@/utils/api', () => ({
  API_BASE_URL: 'http://test:3001',
}));

afterEach(() => {
  vi.unstubAllGlobals();
});

const proposal = (id: number, basePromptKey: string, category: string) => ({
  id,
  basePromptKey,
  category,
  reason: null,
  afterPrompt: `text-${id}`,
  createdAt: '2026-11-28T00:00:00Z',
});

function stubProposals(proposals: unknown[]) {
  const fetchMock = vi.fn(async (url: string) => ({
    ok: true,
    json: async () => (url.endsWith('/proposals') ? { proposals } : { comparison: null }),
  }));
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

describe('PromptEvolutionProposals', () => {
  it('shows a viewpoint candidate by its name without a comparison', async () => {
    const fetchMock = stubProposals([
      proposal(1, 'review_viewpoint_query_failure', '観点: 照会に失敗したときの撤退'),
    ]);
    render(<PromptEvolutionProposals />);
    await waitFor(() =>
      expect(screen.getByText('観点: 照会に失敗したときの撤退')).toBeInTheDocument(),
    );
    expect(screen.queryByText('runComparison')).not.toBeInTheDocument();
    expect(screen.queryByText('comparisonNotRun')).not.toBeInTheDocument();
    expect(screen.getByText('approve')).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('keeps the role label and comparison for a role candidate', async () => {
    stubProposals([proposal(2, 'workflow_role_implementer', 'implementer')]);
    render(<PromptEvolutionProposals />);
    await waitFor(() => expect(screen.getByText('roleLabel:implementer')).toBeInTheDocument());
    expect(screen.getByText('runComparison')).toBeInTheDocument();
  });
});
