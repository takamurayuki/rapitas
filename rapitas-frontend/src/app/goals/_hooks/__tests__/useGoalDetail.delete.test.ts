/**
 * useGoalDetail.delete.test
 *
 * Deleting the whole goal through the hook: success returns null WITHOUT
 * reloading (the goal is gone, a reload would 404), failure returns the
 * backend's sentence, and a failed preview comes back as an error not a throw.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';

const apiFetch = vi.fn();
vi.mock('@/lib/api-client', () => ({ apiFetch: (...args: unknown[]) => apiFetch(...args) }));

import { useGoalDetail } from '../useGoalDetail';

const detailCalls = () => apiFetch.mock.calls.filter(([url]) => url === '/goals/7');

beforeEach(() => {
  apiFetch.mockReset();
  apiFetch.mockImplementation(async (url: string, init?: { method?: string }) => {
    if (url === '/goals/7' && init?.method === 'DELETE') return { id: 7 };
    if (url === '/goals/7') return { id: 7, name: 'G', milestones: [] };
    if (url.startsWith('/tasks?projectId=')) return [];
    if (url === '/goals/7/deletion-preview') {
      return { goalId: 7, name: 'G', milestones: 1, tasks: 2, protectedCount: 0 };
    }
    throw new Error(`unexpected ${url}`);
  });
});

describe('useGoalDetail: deleteGoal', () => {
  it('returns null and does not reload the deleted goal', async () => {
    const { result } = renderHook(() => useGoalDetail(7));
    await waitFor(() => expect(result.current.goal).not.toBeNull());
    const loads = detailCalls().length;

    expect(await result.current.deleteGoal()).toBeNull();

    expect(detailCalls().filter(([, init]) => init?.method === 'DELETE')).toHaveLength(1);
    expect(detailCalls().length - 1).toBe(loads); // only the DELETE was added
  });

  it('returns the backend sentence when the delete fails', async () => {
    const { result } = renderHook(() => useGoalDetail(7));
    await waitFor(() => expect(result.current.goal).not.toBeNull());
    apiFetch.mockRejectedValueOnce(new Error('API Error: 409 - {"error":"消せません"}'));
    expect(await result.current.deleteGoal()).toBe('消せません');
  });

  it('returns the preview, or an error instead of throwing', async () => {
    const { result } = renderHook(() => useGoalDetail(7));
    await waitFor(() => expect(result.current.goal).not.toBeNull());
    expect(await result.current.loadDeletionPreview()).toEqual({
      preview: { goalId: 7, name: 'G', milestones: 1, tasks: 2, protectedCount: 0 },
    });
    apiFetch.mockRejectedValueOnce(new Error('API Error: 500 - {"error":"読めません"}'));
    expect(await result.current.loadDeletionPreview()).toEqual({ error: '読めません' });
  });
});
