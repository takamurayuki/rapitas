/**
 * WorkflowViewer.verify-review.test
 *
 * Task 1688: the `verifyReview` of the files response reaches the verify tab and
 * the parent through the real useWorkflowViewer, and the stage badge words it.
 * Only the fetch hook is mocked.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, cleanup } from '@testing-library/react';
import WorkflowViewer from '../WorkflowViewer';
import WorkflowStatusIndicator from '../WorkflowStatusIndicator';

vi.mock('next-intl', () => {
  const t = (key: string) => key;
  return { useTranslations: () => t };
});
vi.mock('lucide-react', async (importOriginal) => {
  const { buildLucideMock } = await import('@/__tests__/helpers/lucide-react-mock');
  return buildLucideMock(importOriginal);
});
vi.mock('@/utils/api', () => ({ API_BASE_URL: 'http://test:3001' }));
vi.mock('@/lib/sse/shared-event-source', () => ({
  sharedEventSource: {
    subscribe: () => () => {},
    onConnectionChange: () => () => {},
    isConnected: () => true,
  },
}));
vi.mock('../implementation/useImplementationSummary', () => ({
  useImplementationSummary: () => ({
    summary: null,
    error: false,
    isLoading: false,
    refetch: vi.fn(),
  }),
}));

const state = vi.hoisted(() => {
  const empty = { exists: false, content: null, lastModified: null };
  return {
    review: null as 'pending' | 'held' | null,
    refetch: vi.fn(),
    files: {
      research: empty,
      question: empty,
      plan: empty,
      verify: { exists: true, content: '# verify', lastModified: null },
    },
  };
});
vi.mock('@/hooks/workflow/useWorkflowFiles', () => ({
  useWorkflowFiles: () => ({
    files: state.files,
    isLoading: false,
    error: null,
    refetch: state.refetch,
    workflowPath: null,
    workflowStatus: 'in_progress',
    verifyReview: state.review,
  }),
}));

beforeEach(() => {
  state.review = null;
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => ({ ok: false })),
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const renderViewer = (onVerifyReviewChange: (review: unknown) => void) =>
  render(
    <WorkflowViewer
      taskId={1}
      workflowStatus="in_progress"
      onVerifyReviewChange={onVerifyReviewChange}
    />,
  );

describe('WorkflowViewer — verify review', () => {
  it.each(['pending', 'held'] as const)(
    '%s: the verify tab shows the badge without a check and the parent is told',
    async (review) => {
      state.review = review;
      const onChange = vi.fn();
      renderViewer(onChange);
      const badge = await screen.findByTestId('verify-review-badge');
      expect(badge.textContent).toBe(`verifyReview.${review}`);
      expect(badge.closest('button')?.querySelector('.text-green-500')).toBeNull();
      await waitFor(() => expect(onChange).toHaveBeenLastCalledWith(review));
    },
  );

  it('without a review there is no badge and no check, and the parent gets null', () => {
    const onChange = vi.fn();
    renderViewer(onChange);
    expect(screen.queryByTestId('verify-review-badge')).toBeNull();
    // Scoped to the verify tab: the implement tab is checked in `in_progress`.
    const verifyTab = screen.getByText('verifyTab').closest('button');
    expect(verifyTab).not.toBeNull();
    expect(verifyTab?.querySelector('.text-green-500')).toBeNull();
    expect(onChange).toHaveBeenLastCalledWith(null);
  });
});

describe('WorkflowStatusIndicator — verify review', () => {
  it.each([
    ['in_progress', 'pending', 'verifyReview.pending'],
    ['in_progress', 'held', 'verifyReview.held'],
    ['verify_done', 'held', 'verifyReview.held'],
    ['in_progress', null, 'statusIndicator.verifying'],
    // NOTE: A passed verification with no other signal is still preparing the PR (task 1889).
    ['verify_done', null, 'postVerify.pr_preparing'],
    ['plan_approved', 'pending', 'statusIndicator.implementing'],
    ['blocked', 'held', 'statusIndicator.blocked'],
  ] as const)('%s + %s reads %s', (status, review, label) => {
    const { container } = render(<WorkflowStatusIndicator status={status} verifyReview={review} />);
    expect(container.textContent).toBe(label);
  });
});
