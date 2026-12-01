/**
 * useImplementationSummary.test
 *
 * The summary runs git and gh on the server, so WHEN it is fetched is the
 * contract: on open, on a real status change and on reload — nothing else.
 */
import { renderHook, waitFor, act } from '@testing-library/react';
import { useImplementationSummary } from './useImplementationSummary';
import type { WorkflowStatus } from '@/types';

vi.mock('@/utils/api', () => ({ API_BASE_URL: 'http://test:3001' }));

const mockFetch = vi.fn();
const response = (body: unknown, ok = true) => ({ ok, json: () => Promise.resolve(body) });
const summaryOf = (branch: string) => response({ success: true, branch });

type Props = { taskId: number; status: WorkflowStatus | null };
const render = (initialProps: Props) =>
  renderHook(({ taskId, status }: Props) => useImplementationSummary(taskId, status), {
    initialProps,
  });

describe('useImplementationSummary', () => {
  beforeEach(() => {
    mockFetch.mockReset().mockResolvedValue(summaryOf('a'));
    vi.stubGlobal('fetch', mockFetch);
  });
  afterEach(() => vi.unstubAllGlobals());

  it('fetches once on open, including the first status resolution', async () => {
    const view = render({ taskId: 1, status: null });
    view.rerender({ taskId: 1, status: 'plan_approved' });
    view.rerender({ taskId: 1, status: 'plan_approved' });

    await waitFor(() => expect(view.result.current.summary?.branch).toBe('a'));
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(mockFetch).toHaveBeenCalledWith('http://test:3001/workflow/tasks/1/implementation');
  });

  it('fetches again when the status changes and on reload', async () => {
    const view = render({ taskId: 1, status: 'in_progress' });
    view.rerender({ taskId: 1, status: 'verify_done' });
    expect(mockFetch).toHaveBeenCalledTimes(2);

    await act(async () => {
      await view.result.current.refetch();
    });
    expect(mockFetch).toHaveBeenCalledTimes(3);
  });

  it('keeps the previous summary while reloading and after a failure', async () => {
    const view = render({ taskId: 1, status: 'in_progress' });
    await waitFor(() => expect(view.result.current.summary).not.toBeNull());

    mockFetch.mockResolvedValue(response({ success: false }, false));
    await act(async () => {
      await view.result.current.refetch();
    });

    expect(view.result.current.summary?.branch).toBe('a');
    expect(view.result.current.error).toBe(true);
  });

  it('reports a network failure without a summary', async () => {
    mockFetch.mockRejectedValue(new Error('offline'));
    const view = render({ taskId: 1, status: null });

    await waitFor(() => expect(view.result.current.error).toBe(true));
    expect(view.result.current.summary).toBeNull();
    expect(view.result.current.isLoading).toBe(false);
  });

  it('drops a late answer and never shows the previous task', async () => {
    let resolveFirst: (value: unknown) => void = () => {};
    mockFetch.mockImplementationOnce(() => new Promise((r) => (resolveFirst = r)));
    mockFetch.mockResolvedValue(summaryOf('second'));

    const view = render({ taskId: 1, status: 'in_progress' });
    view.rerender({ taskId: 2, status: 'in_progress' });
    expect(view.result.current.summary).toBeNull();
    await waitFor(() => expect(view.result.current.summary?.branch).toBe('second'));

    await act(async () => resolveFirst(summaryOf('first')));
    expect(view.result.current.summary?.branch).toBe('second');
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });
});
