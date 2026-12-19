/**
 * useWizard-contract.test
 *
 * Pins the public shape of useWizard and the wiring between its steps, so the
 * split into smaller hooks cannot change what the page receives. Passes both
 * before and after the split by design.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useWizard } from '../useWizard';
import { PROPOSED_ID_PREFIX } from '../../_utils/constants';

vi.mock('next-intl', () => {
  const t = (key: string) => key;
  return { useTranslations: () => t };
});

const KEYS = [
  't',
  'phase',
  'setPhase',
  'answers',
  'proposals',
  'aiErrorMessage',
  'setAiErrorMessage',
  'pickedProp',
  'setPickedProp',
  'projectContext',
  'setContextField',
  'goToContext',
  'concept',
  'setConcept',
  'changeConcept',
  'startWithConcept',
  'proposedOptions',
  'proposedLoading',
  'proposedReason',
  'history',
  'selectGeneration',
  'review',
  'reviewRound',
  'maxReviewRounds',
  'reviewAnswers',
  'setReviewAnswer',
  'handleRegenerateFromReview',
  'handleAcceptReview',
  'result',
  'setupPhase',
  'agentTargetId',
  'setAgentTargetId',
  'categoryId',
  'setCategoryId',
  'basePath',
  'setBasePath',
  'createdThemePath',
  'setupError',
  'repositoryResult',
  'topRef',
  'dynamicSubs',
  'dynamicElements',
  'localPlatform',
  'setLocalPlatform',
  'localScale',
  'setLocalScale',
  'localPrio',
  'setLocalPrio',
  'diffLabel',
  'handleSelectGenre',
  'handleSubNext',
  'addCustomSub',
  'addCustomElement',
  'handlePlatformGenerate',
  'handleRegenerateProposals',
  'handleGenerateClaudeMd',
  'handleCreateTheme',
  'handleRestart',
  'handleResetSetup',
  'toggleSub',
  'toggleElement',
  'runProposeApps',
];

const proposal = {
  id: 1,
  name: 'App',
  tagline: 'tag',
  concept: 'c',
  unique: 'u',
  difficulty: 'easy',
  tech_hint: [],
};

const json = (body: unknown) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });

const backend = (overrides: Record<string, unknown> = {}) =>
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = String(input);
    const bodies: Record<string, unknown> = {
      'generate-proposals': { proposals: [proposal], aiFailed: true, errorCode: 'timeout' },
      'generate-claude-md': { tech_rationale: 'r', score: 80, claude_md: '# md' },
      'review-spec': { findings: [], questions: [], implementable: true },
      'setup-theme': { success: true, projectPath: '/tmp/app' },
      ...overrides,
    };
    const key = Object.keys(bodies).find((k) => url.endsWith(k));
    return json(key ? bodies[key] : {});
  });

afterEach(() => vi.restoreAllMocks());

describe('useWizard contract', () => {
  it('keeps the proposed-id prefix the backend assigns', () => {
    expect(PROPOSED_ID_PREFIX).toBe('ai_');
  });

  it('returns the same 62 keys', () => {
    const { result } = renderHook(() => useWizard());
    expect(KEYS).toHaveLength(62);
    expect(Object.keys(result.current).sort()).toEqual([...KEYS].sort());
    expect(result.current.maxReviewRounds).toBe(2);
    expect(result.current.diffLabel('easy')).toBe('difficultyEasy');
    expect(result.current.diffLabel('medium')).toBe('difficultyMedium');
    expect(result.current.diffLabel('other')).toBe('difficultyHard');
  });

  it('wires proposals through generation, review, history and theme setup', async () => {
    const fetchSpy = backend();
    const { result } = renderHook(() => useWizard());

    await act(async () => {
      await result.current.handlePlatformGenerate();
    });
    expect(result.current.phase).toBe('proposals');
    expect(result.current.proposals).toEqual([proposal]);
    expect(result.current.aiErrorMessage).toBe('aiTimeout');

    act(() => result.current.setPickedProp(proposal));
    act(() => result.current.goToContext());
    expect(result.current.phase).toBe('context');

    await act(async () => {
      await result.current.handleGenerateClaudeMd();
    });
    expect(result.current.phase).toBe('result');
    expect(result.current.result?.claude_md).toBe('# md');
    expect(result.current.review?.implementable).toBe(true);
    expect(result.current.history).toHaveLength(1);

    await act(async () => {
      await result.current.handleCreateTheme();
    });
    expect(result.current.createdThemePath).toBe('/tmp/app');
    expect(fetchSpy).toHaveBeenCalledTimes(4);
  });

  it('handleCreateTheme は選択を送信に反映する', async () => {
    const fetchSpy = backend();
    const { result } = renderHook(() => useWizard());
    act(() => result.current.setPickedProp(proposal));
    act(() =>
      result.current.selectGeneration({
        result: { tech_rationale: 'r', score: 80, claude_md: '# md' },
      } as unknown as Parameters<typeof result.current.selectGeneration>[0]),
    );

    await act(async () => {
      await result.current.handleCreateTheme(true);
    });

    const call = fetchSpy.mock.calls.find(([url]) => String(url).endsWith('setup-theme'));
    expect(JSON.parse(String(call![1]!.body)).createRepository).toBe(true);
  });

  it('does not generate without a picked proposal', async () => {
    const fetchSpy = backend();
    const { result } = renderHook(() => useWizard());
    act(() => result.current.goToContext());
    await act(async () => {
      await result.current.handleGenerateClaudeMd();
    });
    expect(result.current.phase).toBe('intro');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('clears the picked proposal when proposals are regenerated', async () => {
    backend();
    const { result } = renderHook(() => useWizard());
    act(() => result.current.setPickedProp(proposal));
    await act(async () => {
      await result.current.handleRegenerateProposals();
    });
    expect(result.current.pickedProp).toBeNull();
    expect(result.current.proposals).toEqual([proposal]);
  });

  it('resets on restart but keeps the error message and platform selection', async () => {
    backend({
      'review-spec': {
        findings: [],
        questions: [{ id: 'q', question: 'Q', impact: '', options: [] }],
        implementable: false,
      },
    });
    const { result } = renderHook(() => useWizard());

    act(() => result.current.setLocalPlatform('web'));
    await act(async () => {
      await result.current.handlePlatformGenerate();
    });
    act(() => {
      result.current.setPickedProp(proposal);
      result.current.setContextField('users', '10');
    });
    await act(async () => {
      await result.current.handleGenerateClaudeMd();
    });
    act(() => result.current.setReviewAnswer('q', 'A'));
    expect(result.current.phase).toBe('review');
    expect(result.current.reviewRound).toBe(1);

    act(() => result.current.handleRestart());

    expect(result.current.phase).toBe('intro');
    expect(result.current.answers).toEqual({ genre: '', platform: '', scale: '', priority: '' });
    expect(result.current.proposals).toEqual([]);
    expect(result.current.pickedProp).toBeNull();
    expect(result.current.projectContext).toEqual({});
    expect(result.current.result).toBeNull();
    expect(result.current.review).toBeNull();
    expect(result.current.reviewAnswers).toEqual({});
    expect(result.current.reviewRound).toBe(0);
    expect(result.current.history).toEqual([]);
    expect(result.current.aiErrorMessage).toBe('aiTimeout');
    expect(result.current.localPlatform).toBe('web');
  });

  it('toggles sub-genres and elements on and off', () => {
    const { result } = renderHook(() => useWizard());
    act(() => {
      result.current.toggleSub('a');
      result.current.toggleElement('b');
    });
    expect(result.current.answers.subs).toEqual(['a']);
    expect(result.current.answers.elements).toEqual(['b']);
    act(() => {
      result.current.toggleSub('a');
      result.current.toggleElement('b');
    });
    expect(result.current.answers.subs).toEqual([]);
    expect(result.current.answers.elements).toEqual([]);
  });
});
