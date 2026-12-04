/**
 * useThemeAutoRun.awaiting-approval.test
 *
 * The hook keeps the response's approval-wait list, and reads an older backend
 * that sends none (task 1738).
 */
import { renderHook, waitFor } from '@testing-library/react';
import { useThemeAutoRun } from '../workflow/useThemeAutoRun';

vi.mock('@/utils/api', () => ({ API_BASE_URL: 'http://test:3001' }));

const autoRun = { status: 'idle', startedAt: null };
const entry = {
  taskId: 7,
  title: 'task 7',
  cause: 'manual_approval',
  detail: null,
  since: '2026-12-03T00:00:00.000Z',
};

function stubResponse(extra: Record<string, unknown>) {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ success: true, autoRun, currentTask: null, ...extra }),
    }),
  );
}

describe('useThemeAutoRun — awaitingApproval', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('keeps the approval-wait list from the response', async () => {
    stubResponse({ awaitingApproval: [entry] });
    const { result } = renderHook(() => useThemeAutoRun(5, true));

    await waitFor(() => expect(result.current.data).not.toBeNull());
    expect(result.current.data?.awaitingApproval).toEqual([entry]);
  });

  it('leaves it undefined for a response without the field', async () => {
    stubResponse({});
    const { result } = renderHook(() => useThemeAutoRun(5, true));

    await waitFor(() => expect(result.current.data).not.toBeNull());
    expect(result.current.data?.awaitingApproval).toBeUndefined();
  });
});
