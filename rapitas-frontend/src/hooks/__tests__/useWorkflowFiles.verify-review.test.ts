/**
 * useWorkflowFiles.verify-review.test
 *
 * Task 1688: the review state of the files response, and its refresh.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import { useWorkflowFiles } from '../workflow/useWorkflowFiles';
import { setAppHidden } from '@/hooks/common/app-visibility-store';

vi.mock('next-intl', () => {
  const t = (key: string) => key;
  return { useTranslations: () => t };
});
vi.mock('@/utils/api', () => ({ API_BASE_URL: 'http://test:3001' }));
vi.mock('@/lib/sse/shared-event-source', () => ({
  sharedEventSource: { subscribe: () => () => {} },
}));

const mockFilesResponse = {
  research: { type: 'research', exists: false },
  question: { type: 'question', exists: false },
  plan: { type: 'plan', exists: false },
  verify: { type: 'verify', exists: false },
  workflowStatus: 'plan_created',
};

/** Task 1688: the review state of the files response, and its refresh. */
describe('useWorkflowFiles verify review', () => {
  const stubResponse = (extra: Record<string, unknown>) =>
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ ...mockFilesResponse, ...extra }),
      }),
    );
  const flush = () => act(async () => {});

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    setAppHidden(false);
  });

  it('returns verifyReview and clears it as soon as the task changes', async () => {
    stubResponse({ workflowStatus: 'in_progress', verifyReview: 'held' });
    const { result, rerender, unmount } = renderHook(({ id }) => useWorkflowFiles(id), {
      initialProps: { id: 1 },
    });
    await waitFor(() => expect(result.current.verifyReview).toBe('held'));
    vi.stubGlobal(
      'fetch',
      vi.fn(() => new Promise(() => {})),
    );
    rerender({ id: 2 });
    expect(result.current.verifyReview).toBeNull();
    unmount();
  });

  it('returns null when the response has no verifyReview', async () => {
    stubResponse({});
    const { result } = renderHook(() => useWorkflowFiles(1));
    await waitFor(() => expect(result.current.workflowStatus).toBe('plan_created'));
    expect(result.current.verifyReview).toBeNull();
  });

  // No broadcast announces the start of a review: the status stays in_progress.
  it('refetches every 10s while in_progress, not while hidden or after unmount', async () => {
    vi.useFakeTimers();
    stubResponse({ workflowStatus: 'in_progress' });
    const { result, unmount } = renderHook(() => useWorkflowFiles(1));
    await flush();
    expect(fetch).toHaveBeenCalledTimes(1);

    stubResponse({ workflowStatus: 'in_progress', verifyReview: 'pending' });
    await act(async () => vi.advanceTimersByTime(9999));
    expect(fetch).toHaveBeenCalledTimes(0);
    await act(async () => vi.advanceTimersByTime(1));
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(result.current.verifyReview).toBe('pending');

    setAppHidden(true);
    await act(async () => vi.advanceTimersByTime(30000));
    expect(fetch).toHaveBeenCalledTimes(1);
    setAppHidden(false);

    unmount();
    await act(async () => vi.advanceTimersByTime(30000));
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each(['plan_approved', 'verify_done', 'completed'])('does not poll at %s', async (status) => {
    vi.useFakeTimers();
    stubResponse({ workflowStatus: status });
    const { unmount } = renderHook(() => useWorkflowFiles(1));
    await flush();
    await act(async () => vi.advanceTimersByTime(60000));
    expect(fetch).toHaveBeenCalledTimes(1);
    unmount();
  });
});
