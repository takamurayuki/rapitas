/**
 * goals-api.test
 *
 * A refused confirmation must show the person the backend's own sentence
 * ("すべての達成条件を確認してください"), not the raw "API Error: 409 …" text.
 * The confirmation must also carry the screen mark the backend requires.
 */
import { describe, it, expect, vi } from 'vitest';
import { apiErrorMessage, goalsApi } from '../goals-api';

vi.mock('@/utils/api', () => ({ API_BASE_URL: 'http://test:3001' }));

const mockOfflineFetch = vi.fn();
vi.mock('@/lib/offline-queue', () => ({
  offlineFetch: (...args: unknown[]) => mockOfflineFetch(...args),
}));

describe('goalsApi.confirmMilestone', () => {
  it("sends the confirmation tagged as the person's own screen action", async () => {
    mockOfflineFetch.mockResolvedValue({ ok: true, status: 200, json: async () => ({ id: 3 }) });
    await goalsApi.confirmMilestone(3, ['模試で7割'], '74%');

    expect(mockOfflineFetch).toHaveBeenCalledTimes(1);
    const [url, init] = mockOfflineFetch.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('http://test:3001/milestones/3/confirm');
    expect(init.method).toBe('POST');
    expect((init.headers as Record<string, string>)['X-Rapitas-Source']).toBe('ui');
  });
});

describe('apiErrorMessage', () => {
  it('extracts the error sentence from an apiFetch error', () => {
    const err = new Error(
      'API Error: 409 (POST /milestones/3/confirm) - {"error":"すべての達成条件を確認してください","code":"milestone_criteria_unchecked"}',
    );
    expect(apiErrorMessage(err)).toBe('すべての達成条件を確認してください');
  });

  it.each([
    new Error('API Error: 500 (GET /goals) - Internal Server Error'),
    new Error('timeout'),
    'not an error',
    null,
  ])('returns null when there is no backend sentence (%p)', (err) => {
    expect(apiErrorMessage(err)).toBeNull();
  });
});
