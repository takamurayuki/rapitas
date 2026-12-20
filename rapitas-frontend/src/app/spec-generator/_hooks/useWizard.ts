'use client';
/**
 * useWizard
 *
 * Composes the wizard's hooks into the single state-and-actions object the page
 * renders from, and owns the hearing answers and the picked proposal.
 * NOT responsible for proposal generation or the review round — see
 * useProposalGeneration and useSpecReview.
 */

import { useState, useEffect, useRef } from 'react';
import { useTranslations } from 'next-intl';
import type { AppAnswers, AppProposal, ProjectContext, WizardPhase } from '../_types/types';
import { MAX_REVIEW_ROUNDS } from '../_utils/review-rounds';
import { useThemeSetup, type SetupPhase } from './useThemeSetup';
import { useOptionCatalog } from './useOptionCatalog';
import { useGenerationHistory } from './useGenerationHistory';
import { useConceptCandidates } from './useConceptCandidates';
import { useProposalGeneration } from './useProposalGeneration';
import { useSpecReview } from './useSpecReview';

export type { SetupPhase, WizardPhase };

/**
 * Manages all wizard state and exposes typed actions to phase components.
 *
 * @returns wizard state and action handlers / ウィザードの状態とアクションハンドラ
 */
export function useWizard() {
  const t = useTranslations('specGenerator');

  const [phase, setPhase] = useState<WizardPhase>('intro');
  const [answers, setAnswers] = useState<AppAnswers>({
    genre: '',
    platform: '',
    scale: '',
    priority: '',
  });
  const [pickedProp, setPickedProp] = useState<AppProposal | null>(null);
  // Elicited project facts. Blank fields stay blank on purpose: the route sends
  // them as 未確認 so the generator records an assumption instead of inventing
  // a figure.
  const [projectContext, setProjectContext] = useState<ProjectContext>({});
  const setup = useThemeSetup(t);
  const topRef = useRef<HTMLDivElement>(null);

  const catalog = useOptionCatalog({ answers, setAnswers, t });
  const generations = useGenerationHistory();
  const candidates = useConceptCandidates();
  const { dynamicSubs, dynamicElements } = catalog;
  const options = { dynamicSubs, dynamicElements, dynGenres: candidates.proposed.genre };
  const proposalStep = useProposalGeneration({ t, ...options, setPhase });
  const { runProposeApps } = proposalStep;
  const spec = useSpecReview({
    t,
    answers,
    pickedProp,
    projectContext,
    ...options,
    recordGeneration: generations.record,
    setPhase,
  });

  // Platform phase local selections — kept at top level to avoid conditional hooks
  const [localPlatform, setLocalPlatform] = useState<string | null>(null);
  const [localScale, setLocalScale] = useState<string | null>(null);
  const [localPrio, setLocalPrio] = useState<string | null>(null);

  useEffect(() => {
    setLocalPlatform(answers.platform || null);
    setLocalScale(answers.scale || null);
    setLocalPrio(answers.priority || null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    topRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [phase]);

  const diffLabel = (d: string) =>
    d === 'easy'
      ? t('difficultyEasy')
      : d === 'medium'
        ? t('difficultyMedium')
        : t('difficultyHard');

  /**
   * Selects a genre and transitions to the sub-genre phase, seeding the
   * sub-genre options from the local static catalog (no AI call — options are
   * self-owned; users add their own via the free-input field). Switching genre
   * resets sub-genre selections since sub-genres are genre-specific.
   *
   * @param genreId - the genre id to select / 選択するジャンルID
   */
  const handleSelectGenre = (genreId: string) => {
    setAnswers((a) => ({ ...a, genre: genreId, subs: [], elements: [] }));
    setPhase('sub');
    catalog.seedSubs(genreId);
    void candidates
      .fetchFor('subs', { genre: genreId })
      .then((items) => catalog.mergeProposed('subs', items));
  };

  /**
   * Advances from sub-genre to elements phase, seeding the element options from
   * the local static catalog on first entry. Re-entry preserves any custom
   * elements the user already added.
   *
   * @param _selectedSubIds - selected sub-genre ids (unused; selection lives in answers) / 選択済みサブジャンルID（未使用）
   */
  const handleSubNext = (_selectedSubIds: string[]) => {
    setPhase('elements');
    catalog.seedElements();
    void candidates
      .fetchFor('elements', { genre: answers.genre, subs: answers.subs })
      .then((items) => catalog.mergeProposed('elements', items));
  };

  /**
   * Commits platform/scale/priority selections and triggers AI proposal generation.
   */
  const handlePlatformGenerate = async () => {
    const next: AppAnswers = {
      ...answers,
      platform: localPlatform || '',
      scale: localScale || '',
      priority: localPrio || '',
    };
    setAnswers(next);
    await runProposeApps(next);
  };

  /**
   * Re-runs proposal generation with current answers, resetting picked proposal.
   */
  const handleRegenerateProposals = async () => {
    setPickedProp(null);
    await runProposeApps(answers);
  };

  /** Sets one elicited fact; blank clears it back to 未確認. */
  const setContextField = (key: keyof ProjectContext, value: string) =>
    setProjectContext((prev) => ({ ...prev, [key]: value }));

  /**
   * Moves from the chosen proposal to the elicitation step.
   *
   * NOTE: Generation used to start here. Asking first is the whole point: the
   * questions can be concrete now that the app is chosen, and the answers stop
   * the model from inventing the figures that decide the architecture.
   */
  const goToContext = () => {
    if (!pickedProp) return;
    setPhase('context');
  };

  /**
   * Starts the wizard with options derived from the user's own words.
   *
   * The genre screen is shown immediately and the proposals are appended when
   * they arrive: a spinner here would make the entry worse than the fixed
   * catalog it is meant to improve on.
   */
  const startWithConcept = () => {
    setPhase('genre');
    void candidates.fetchFor('genre');
  };

  /** Re-derives the proposals after the concept is edited mid-flow. */
  const changeConcept = (next: string) => {
    candidates.setConcept(next);
    if (!next.trim()) return;
    void candidates.fetchFor('genre');
  };

  /**
   * Resets all wizard state back to the intro phase.
   */
  const handleRestart = () => {
    setPhase('intro');
    setAnswers({ genre: '', platform: '', scale: '', priority: '' });
    proposalStep.reset();
    setPickedProp(null);
    setProjectContext({});
    catalog.reset();
    generations.reset();
    candidates.reset();
    spec.reset();
    setup.reset();
  };

  const toggleSub = (id: string) =>
    setAnswers((a) => ({
      ...a,
      subs: a.subs?.includes(id) ? a.subs.filter((x) => x !== id) : [...(a.subs || []), id],
    }));

  const toggleElement = (id: string) =>
    setAnswers((a) => ({
      ...a,
      elements: a.elements?.includes(id)
        ? a.elements.filter((x) => x !== id)
        : [...(a.elements || []), id],
    }));

  return {
    t,
    phase,
    setPhase,
    answers,
    proposals: proposalStep.proposals,
    aiErrorMessage: proposalStep.aiErrorMessage,
    setAiErrorMessage: proposalStep.setAiErrorMessage,
    pickedProp,
    setPickedProp,
    projectContext,
    setContextField,
    goToContext,
    concept: candidates.concept,
    setConcept: candidates.setConcept,
    changeConcept,
    startWithConcept,
    proposedOptions: candidates.proposed,
    proposedLoading: candidates.loading,
    proposedReason: candidates.degraded,
    history: generations.history,
    selectGeneration: spec.selectGeneration,
    review: spec.review,
    reviewRound: spec.reviewRound,
    maxReviewRounds: MAX_REVIEW_ROUNDS,
    reviewAnswers: spec.reviewAnswers,
    setReviewAnswer: spec.setReviewAnswer,
    handleRegenerateFromReview: spec.handleRegenerateFromReview,
    handleAcceptReview: spec.handleAcceptReview,
    result: spec.result,
    setupPhase: setup.setupPhase,
    agentTargetId: setup.agentTargetId,
    setAgentTargetId: setup.setAgentTargetId,
    categoryId: setup.categoryId,
    setCategoryId: setup.setCategoryId,
    basePath: setup.basePath,
    setBasePath: setup.setBasePath,
    createdThemePath: setup.createdThemePath,
    setupError: setup.setupError,
    repositoryResult: setup.repositoryResult,
    topRef,
    dynamicSubs,
    dynamicElements,
    localPlatform,
    setLocalPlatform,
    localScale,
    setLocalScale,
    localPrio,
    setLocalPrio,
    diffLabel,
    handleSelectGenre,
    handleSubNext,
    addCustomSub: catalog.addCustomSub,
    addCustomElement: catalog.addCustomElement,
    handlePlatformGenerate,
    handleRegenerateProposals,
    handleGenerateClaudeMd: spec.handleGenerateClaudeMd,
    handleCreateTheme: (createRepository?: boolean) =>
      setup.createTheme(pickedProp, spec.result, createRepository),
    handleRestart,
    handleResetSetup: setup.resetSetup,
    toggleSub,
    toggleElement,
    runProposeApps,
  };
}
