'use client';
/**
 * useSpecReview
 *
 * Owns document generation and the review round that follows it: the generated
 * package, the findings, the user's answers and the round count.
 * NOT responsible for storing the history — the caller records each package.
 */

import { useState } from 'react';
import type {
  AppAnswers,
  AppProposal,
  DynamicItem,
  GenerateResult,
  ProjectContext,
  ReviewSpecResult,
  WizardPhase,
} from '../_types/types';
import { generateClaudeMd, reviewSpec } from '../_utils/api';
import { formatReviewAnswers, shouldReviewAgain } from '../_utils/review-rounds';
import type { GenerationEntry } from './useGenerationHistory';

/** What {@link useSpecReview} needs from the wizard. */
interface SpecReviewDeps {
  t: (key: string) => string;
  answers: AppAnswers;
  pickedProp: AppProposal | null;
  projectContext: ProjectContext;
  dynamicSubs: DynamicItem[];
  dynamicElements: DynamicItem[];
  /** Concept-proposed genre items. / 題材から提案されたジャンル */
  dynGenres: readonly DynamicItem[] | undefined;
  recordGeneration: (entry: Omit<GenerationEntry, 'round' | 'at'>) => void;
  setPhase: (phase: WizardPhase) => void;
}

/**
 * Generates the document package for the picked proposal and runs its review.
 *
 * @param deps - Wizard answers, option lists and callbacks / ウィザードの回答と操作
 * @returns The package, the review state and the actions / 生成物・レビュー状態・操作
 */
export function useSpecReview({
  t,
  answers,
  pickedProp,
  projectContext,
  dynamicSubs,
  dynamicElements,
  dynGenres,
  recordGeneration,
  setPhase,
}: SpecReviewDeps) {
  const [result, setResult] = useState<GenerateResult | null>(null);
  // The review round's findings/questions and the user's answers to them.
  const [review, setReview] = useState<ReviewSpecResult | null>(null);
  const [reviewAnswers, setReviewAnswers] = useState<Record<string, string>>({});
  /** Review rounds already shown, so the wizard cannot be held open forever. */
  const [reviewRound, setReviewRound] = useState(0);

  /**
   * Generates the final document package for the picked proposal.
   *
   * @param answersBlock - Answers to a previous round's questions / 壁打ちの回答
   */
  const handleGenerateClaudeMd = async (answersBlock?: string) => {
    if (!pickedProp) return;
    setPhase('generating');
    let generated: GenerateResult | null = null;
    try {
      generated = await generateClaudeMd(
        t,
        answers,
        pickedProp,
        dynamicSubs,
        dynamicElements,
        projectContext,
        answersBlock,
        dynGenres,
      );
      setResult(generated);
    } catch {
      setResult({
        tech_rationale: '',
        score: 90,
        claude_md: t('errorOccurred'),
      });
      setPhase('result');
      return;
    }

    // Review the documents before showing them as finished. A failure here must
    // not strand the user on a spinner, so any problem falls through to result.
    if (!generated) {
      setPhase('result');
      return;
    }
    // Recorded on the review path too; this covers the case where the review
    // itself could not run, so a package is never produced without an entry.
    setPhase('reviewing');
    try {
      const r = await reviewSpec({
        requirements: generated.requirements,
        design: generated.design,
        adr: generated.adr,
      });
      setReview(r);
      recordGeneration({ result: generated, review: r, answersBlock });
      // The round that just finished counts BEFORE deciding, so the cap is a
      // cap on rounds SHOWN rather than on regenerations attempted.
      const shown = reviewRound + 1;
      if (!shouldReviewAgain({ round: reviewRound, implementable: r.implementable })) {
        setPhase('result');
        return;
      }
      setReviewRound(shown);
      // NOTE: answers are deliberately NOT cleared. Clearing them made every
      // round look like a fresh interrogation and is why answering never
      // reached the result (reported 2026-10-12). A question the model repeats
      // keeps the answer already given; a new question starts empty.
      setPhase('review');
    } catch {
      recordGeneration({ result: generated, review: null, answersBlock });
      setPhase('result');
    }
  };

  /**
   * Restores a previously generated package without calling the model again.
   *
   * @param entry - The history entry to return to / 戻る履歴
   */
  const selectGeneration = (entry: GenerationEntry) => {
    setResult(entry.result);
    setReview(entry.review);
    setReviewAnswers({});
    setPhase('result');
  };

  /** Records one answer to a review question. */
  const setReviewAnswer = (id: string, value: string) =>
    setReviewAnswers((prev) => ({ ...prev, [id]: value }));

  /** Regenerates the package with the review answers folded in. */
  const handleRegenerateFromReview = async () => {
    const block = formatReviewAnswers(review?.questions ?? [], reviewAnswers);
    if (!block) return;
    await handleGenerateClaudeMd(block);
  };

  /** Accepts the documents as they stand and moves to the result. */
  const handleAcceptReview = () => setPhase('result');

  const reset = () => {
    setReview(null);
    setReviewAnswers({});
    setReviewRound(0);
    setResult(null);
  };

  return {
    result,
    review,
    reviewAnswers,
    reviewRound,
    handleGenerateClaudeMd,
    selectGeneration,
    setReviewAnswer,
    handleRegenerateFromReview,
    handleAcceptReview,
    reset,
  };
}
