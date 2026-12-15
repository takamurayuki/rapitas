/**
 * useSpecReview.test
 *
 * Generation and review must never strand the user: every failure falls
 * through to the result, the review is capped, and answers survive a round.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useSpecReview } from '../useSpecReview';
import { generateClaudeMd, reviewSpec } from '../../_utils/api';
import type { AppProposal, ReviewSpecResult } from '../../_types/types';

vi.mock('../../_utils/api', () => ({ generateClaudeMd: vi.fn(), reviewSpec: vi.fn() }));

const t = (key: string) => key;
const proposal: AppProposal = {
  id: 1,
  name: 'App',
  tagline: 'tag',
  concept: 'c',
  unique: 'u',
  difficulty: 'easy',
  tech_hint: [],
};
const generated = { tech_rationale: 'r', score: 80, claude_md: '# md' };
const open: ReviewSpecResult = {
  findings: [],
  questions: [{ id: 'q', question: 'Q', impact: '', options: [] }],
  implementable: false,
};
const clean: ReviewSpecResult = { ...open, implementable: true };

const setup = (pickedProp: AppProposal | null = proposal) => {
  const setPhase = vi.fn();
  const recordGeneration = vi.fn();
  const hook = renderHook(() =>
    useSpecReview({
      t,
      answers: { genre: 'game', platform: 'web', scale: 'solo', priority: 'speed' },
      pickedProp,
      projectContext: {},
      dynamicSubs: [],
      dynamicElements: [],
      dynGenres: undefined,
      recordGeneration,
      setPhase,
    }),
  );
  const generate = (block?: string) => act(() => hook.result.current.handleGenerateClaudeMd(block));
  const regenerate = () => act(() => hook.result.current.handleRegenerateFromReview());
  return { ...hook, setPhase, recordGeneration, generate, regenerate };
};

beforeEach(() => {
  vi.mocked(generateClaudeMd).mockReset().mockResolvedValue(generated);
  vi.mocked(reviewSpec).mockReset().mockResolvedValue(open);
});
afterEach(() => vi.restoreAllMocks());

describe('useSpecReview', () => {
  it('does nothing without a picked proposal', async () => {
    const { setPhase, generate } = setup(null);
    await generate();
    expect(generateClaudeMd).not.toHaveBeenCalled();
    expect(setPhase).not.toHaveBeenCalled();
  });

  it('shows the error package and records nothing when generation fails', async () => {
    vi.mocked(generateClaudeMd).mockRejectedValue(new Error('down'));
    const { result, setPhase, recordGeneration, generate } = setup();

    await generate();

    expect(result.current.result).toEqual({
      tech_rationale: '',
      score: 90,
      claude_md: 'errorOccurred',
    });
    expect(setPhase.mock.calls).toEqual([['generating'], ['result']]);
    expect(reviewSpec).not.toHaveBeenCalled();
    expect(recordGeneration).not.toHaveBeenCalled();
  });

  it('records one entry and shows the result when the review fails', async () => {
    vi.mocked(reviewSpec).mockRejectedValue(new Error('down'));
    const { result, setPhase, recordGeneration, generate } = setup();

    await generate('- Q → A');

    expect(recordGeneration.mock.calls).toEqual([
      [{ result: generated, review: null, answersBlock: '- Q → A' }],
    ]);
    expect(result.current.review).toBeNull();
    expect(setPhase).toHaveBeenLastCalledWith('result');
  });

  it('goes straight to the result when the package is implementable', async () => {
    vi.mocked(reviewSpec).mockResolvedValue(clean);
    const { result, setPhase, recordGeneration, generate } = setup();

    await generate();

    expect(setPhase.mock.calls).toEqual([['generating'], ['reviewing'], ['result']]);
    expect(recordGeneration).toHaveBeenCalledTimes(1);
    expect(result.current.reviewRound).toBe(0);
    expect(result.current.review).toEqual(clean);
  });

  it('shows two rounds at most, keeping the answers between them', async () => {
    const { result, setPhase, recordGeneration, generate, regenerate } = setup();

    await generate();
    expect(result.current.reviewRound).toBe(1);
    expect(setPhase).toHaveBeenLastCalledWith('review');

    act(() => result.current.setReviewAnswer('q', 'A'));
    await regenerate();
    expect(vi.mocked(generateClaudeMd).mock.calls[1]?.[6]).toBe('- Q → A');
    expect(result.current.reviewRound).toBe(2);
    expect(result.current.reviewAnswers).toEqual({ q: 'A' });
    expect(setPhase).toHaveBeenLastCalledWith('review');

    await regenerate();
    expect(result.current.reviewRound).toBe(2);
    expect(setPhase).toHaveBeenLastCalledWith('result');
    expect(recordGeneration).toHaveBeenCalledTimes(3);
  });

  it('does not regenerate when the answers are blank or there is no review', async () => {
    const { result, generate, regenerate } = setup();
    await regenerate();
    expect(generateClaudeMd).not.toHaveBeenCalled();

    await generate();
    act(() => result.current.setReviewAnswer('q', '   '));
    await regenerate();

    expect(generateClaudeMd).toHaveBeenCalledTimes(1);
  });

  it('selectGeneration restores the entry and clears answers, not the round', async () => {
    const { result, setPhase, generate } = setup();
    await generate();
    act(() => result.current.setReviewAnswer('q', 'A'));
    const older = { ...generated, claude_md: '# old' };

    act(() => result.current.selectGeneration({ round: 1, result: older, review: null, at: 0 }));

    expect(result.current.result).toEqual(older);
    expect(result.current.review).toBeNull();
    expect(result.current.reviewAnswers).toEqual({});
    expect(result.current.reviewRound).toBe(1);
    expect(setPhase).toHaveBeenLastCalledWith('result');
  });

  it('accepts the review as it stands, and reset clears everything', async () => {
    const { result, setPhase, generate } = setup();
    await generate();
    act(() => result.current.setReviewAnswer('q', 'A'));

    act(() => result.current.handleAcceptReview());
    expect(setPhase).toHaveBeenLastCalledWith('result');
    act(() => result.current.reset());

    expect(result.current.result).toBeNull();
    expect(result.current.review).toBeNull();
    expect(result.current.reviewAnswers).toEqual({});
    expect(result.current.reviewRound).toBe(0);
  });
});
