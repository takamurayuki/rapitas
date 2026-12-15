'use client';
/**
 * useProposalGeneration
 *
 * Owns the app-proposal step: the proposals, the AI failure message and the
 * proposing → proposals transition.
 * NOT responsible for which proposal is picked — the wizard owns that.
 */

import { useState } from 'react';
import type { AppAnswers, AppProposal, DynamicItem, WizardPhase } from '../_types/types';
import { proposeApps } from '../_utils/api';

/** What {@link useProposalGeneration} needs from the wizard. */
interface ProposalGenerationDeps {
  t: (key: string) => string;
  dynamicSubs: DynamicItem[];
  dynamicElements: DynamicItem[];
  /** Concept-proposed genre items. / 題材から提案されたジャンル */
  dynGenres: readonly DynamicItem[] | undefined;
  setPhase: (phase: WizardPhase) => void;
}

/**
 * Generates app proposals from the wizard's answers.
 *
 * @param deps - Translator, option lists and the phase setter / 翻訳関数・選択肢・画面切替
 * @returns The proposals, the failure message and the actions / 提案・エラー文・操作
 */
export function useProposalGeneration({
  t,
  dynamicSubs,
  dynamicElements,
  dynGenres,
  setPhase,
}: ProposalGenerationDeps) {
  const [proposals, setProposals] = useState<AppProposal[]>([]);
  const [aiErrorMessage, setAiErrorMessage] = useState('');

  /**
   * Maps the propose-apps route's stable error code to a translated message.
   * The route never sends prose directly — only a locale-independent code —
   * so the UI always shows an i18n string, never raw API text.
   *
   * @param code - error code from the route ('parse_failed' | 'server_error' | 'timeout' | 'connection_failed') / ルートからのエラーコード
   * @returns translated error message / 翻訳済みエラーメッセージ
   */
  const translateAiErrorCode = (code: string): string => {
    switch (code) {
      case 'parse_failed':
        return t('aiParseFailed');
      case 'timeout':
        return t('aiTimeout');
      case 'connection_failed':
        return t('aiConnectionFailed');
      case 'server_error':
        return t('aiServerError');
      default:
        return t('proposalGenerateFailed');
    }
  };

  /**
   * Runs AI proposal generation and transitions through proposing → proposals phases.
   *
   * @param overrideAnswers - answers snapshot including platform/scale/priority / プラットフォーム等を含む回答スナップショット
   */
  const runProposeApps = async (overrideAnswers: AppAnswers) => {
    setPhase('proposing');
    try {
      const r = await proposeApps(t, overrideAnswers, dynamicSubs, dynamicElements, dynGenres);
      setProposals(r.proposals || []);
      if (r.aiFailed && r.errorCode) {
        setAiErrorMessage(translateAiErrorCode(r.errorCode));
      } else {
        setAiErrorMessage('');
      }
    } catch {
      setProposals([]);
      setAiErrorMessage(t('proposalGenerateFailed'));
    }
    setPhase('proposals');
  };

  /** Drops the proposals for a restart; the message is deliberately left as is. */
  const reset = () => setProposals([]);

  return { proposals, aiErrorMessage, setAiErrorMessage, runProposeApps, reset };
}
