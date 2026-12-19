/**
 * useProposalGeneration.test
 *
 * The proposal step must always end on the proposals screen, show a translated
 * message only for an AI failure that names its code, and never raw API text.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useProposalGeneration } from '../useProposalGeneration';

const t = (key: string) => key;
const answers = { genre: 'game', platform: 'web', scale: 'solo', priority: 'speed' };
const proposal = {
  id: 1,
  name: 'App',
  tagline: 'tag',
  concept: 'c',
  unique: 'u',
  difficulty: 'easy',
  tech_hint: [],
};

const respond = (...bodies: unknown[]) => {
  const spy = vi.spyOn(globalThis, 'fetch');
  for (const body of bodies) {
    spy.mockResolvedValueOnce(new Response(JSON.stringify(body), { status: 200 }));
  }
  return spy;
};

const setup = () => {
  const setPhase = vi.fn();
  const hook = renderHook(() =>
    useProposalGeneration({
      t,
      dynamicSubs: [],
      dynamicElements: [],
      dynGenres: [{ id: 'game', icon: 'Plus', label: '提案ジャンル' }],
      setPhase,
    }),
  );
  const run = () => act(() => hook.result.current.runProposeApps(answers));
  return { ...hook, setPhase, run };
};

afterEach(() => vi.restoreAllMocks());

describe('useProposalGeneration', () => {
  it('passes through proposing to proposals and keeps what came back', async () => {
    const spy = respond({ proposals: [proposal] });
    const { result, setPhase, run } = setup();

    await run();

    expect(setPhase.mock.calls).toEqual([['proposing'], ['proposals']]);
    expect(result.current.proposals).toEqual([proposal]);
    expect(result.current.aiErrorMessage).toBe('');
    expect(String(spy.mock.calls[0]?.[1]?.body)).toContain('提案ジャンル');
  });

  it.each([
    ['parse_failed', 'aiParseFailed'],
    ['timeout', 'aiTimeout'],
    ['connection_failed', 'aiConnectionFailed'],
    ['server_error', 'aiServerError'],
    ['something_new', 'proposalGenerateFailed'],
  ])('translates the %s code', async (errorCode, message) => {
    respond({ proposals: [], aiFailed: true, errorCode });
    const { result, run } = setup();

    await run();

    expect(result.current.aiErrorMessage).toBe(message);
  });

  it('shows no message unless both aiFailed and errorCode are present', async () => {
    respond({ aiFailed: true }, { errorCode: 'timeout' });
    const { result, run } = setup();

    await run();
    expect(result.current.proposals).toEqual([]);
    expect(result.current.aiErrorMessage).toBe('');
    await run();
    expect(result.current.aiErrorMessage).toBe('');
  });

  it('still reaches proposals when the request fails, with an empty list', async () => {
    respond({ proposals: [proposal] });
    const { result, setPhase, run } = setup();
    await run();
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('offline'));

    await run();

    expect(result.current.proposals).toEqual([]);
    expect(result.current.aiErrorMessage).toBe('proposalGenerateFailed');
    expect(setPhase).toHaveBeenLastCalledWith('proposals');
  });

  it('reset drops the proposals and leaves the error message', async () => {
    respond({ proposals: [proposal], aiFailed: true, errorCode: 'timeout' });
    const { result, run } = setup();
    await run();

    act(() => result.current.reset());

    expect(result.current.proposals).toEqual([]);
    expect(result.current.aiErrorMessage).toBe('aiTimeout');
  });
});
