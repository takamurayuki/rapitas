/**
 * useConceptCandidates.test
 *
 * Pins that option candidates are fetched from the backend window (the
 * static-export desktop build has no /api/* routes) and that its answers are
 * still read the same way.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useConceptCandidates } from '../useConceptCandidates';
import { API_BASE_URL } from '@/utils/api';

const respond = (body: unknown) =>
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(
    new Response(JSON.stringify(body), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }),
  );

afterEach(() => vi.restoreAllMocks());

describe('useConceptCandidates', () => {
  it('posts the concept to the backend window and keeps the items', async () => {
    const fetchSpy = respond({ candidates: [{ id: 'ai_a', label: 'あ' }] });
    const { result } = renderHook(() => useConceptCandidates());
    act(() => result.current.setConcept('会議の道具'));

    await act(async () => {
      await result.current.fetchFor('subs', { genre: '健康' });
    });

    expect(fetchSpy).toHaveBeenCalledWith(
      `${API_BASE_URL}/ai/claude-md/generate-option-candidates`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ concept: '会議の道具', level: 'subs', picked: { genre: '健康' } }),
      },
    );
    expect(result.current.proposed.subs).toEqual([{ id: 'ai_a', icon: 'Sparkles', label: 'あ' }]);
  });

  it('explains a thinner screen from the errorCode', async () => {
    respond({ candidates: [], errorCode: 'timeout' });
    const { result } = renderHook(() => useConceptCandidates());
    act(() => result.current.setConcept('会議の道具'));

    await act(async () => {
      await result.current.fetchFor('genre');
    });

    expect(result.current.degraded.genre).toBe('お題からの提案は時間内に返りませんでした。');
  });

  it('does not call the backend without a concept', async () => {
    const fetchSpy = respond({ candidates: [] });
    const { result } = renderHook(() => useConceptCandidates());

    await act(async () => {
      await result.current.fetchFor('genre');
    });

    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
