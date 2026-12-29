/**
 * delegation-exclusion
 *
 * Whether ラピ may answer one waiting question under delegation (task 1746,
 * decision d1): every structural condition and the word check must pass, and
 * the first one that fails is returned as the reason. Anything that cannot be
 * confirmed is a refusal. Pure; the caller reads the DB. NOT responsible for
 * applying the answer.
 */
import { createHash } from 'node:crypto';
import { parseQuestionOptionsBlock } from '../../workflow/question-options-parser';
import { hasCriteriaChanges } from '../../workflow/question-criteria-changes';
import { CRITERIA_QUESTION_ID } from '../../workflow/research-criteria-question';
import { categorizeQuestion, categorizeRecord } from '../answer-records/question-category';
import type { RecordCategory } from '../answer-records/answer-record-types';
import { questionNeedsHuman } from '../decision-inbox-question';
import type { ShadowRow } from '../shadow/shadow-types';
import { findExcludedTerm, type TermGroup } from './delegation-exclusion-terms';
import { APPLICABLE_KINDS, DELEGATION_KINDS, type DelegationKind } from './delegation-policy';

/** Why a question is left to a person. */
export type ExclusionReason =
  | 'kind_disabled'
  | 'kind_not_delegable'
  | 'cause_not_allowed'
  | 'unparseable'
  | 'no_recommendation'
  | 'flagged_option'
  | 'needs_human'
  | 'no_shadow'
  | 'stale_shadow'
  | 'truncated'
  | 'shadow_escalated'
  | 'shadow_incomplete'
  | 'excluded'
  | 'theme_paused'
  | 'stopping'
  | 'revision_route'
  | 'criteria_changed'
  | TermGroup;

/** What one question is judged from. */
export interface EligibilityInput {
  /** Kinds whose newest state is `active`. A mixed question needs all of its kinds here. */
  activeKinds: ReadonlySet<string>;
  /** Cause of the `awaiting_question` transition. */
  pauseCause: string;
  /** Question kind of the pause (execution_continuation, ...). */
  questionKind: string | null;
  /** The current question.md. */
  content: string;
  /** The pause's shadow row; null when it has none. */
  shadow: Pick<ShadowRow, 'state' | 'questionSha256' | 'bodyTruncated' | 'variants'> | null;
  task: { autoRunExcluded: boolean; stopping: boolean; themePaused: boolean };
  /** The criteria are still the version the criteria question was asked about. */
  criteriaRevisionCurrent: boolean;
}

/** One applied choice. */
export interface DelegatedSelection {
  questionId: string;
  selectedKey: string;
  reason: string;
}

export type Eligibility =
  | {
      ok: true;
      category: RecordCategory;
      /** The kinds the questions contain, in `DELEGATION_KINDS` order. */
      kinds: DelegationKind[];
      selections: DelegatedSelection[];
    }
  | { ok: false; reason: ExclusionReason; category: RecordCategory | null };

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

/**
 * Judge one question. Conditions are checked in a fixed order; the first
 * failure is the reason.
 *
 * @param input - The question, its pause, its shadow row and its task. / 質問と周辺の状態
 * @returns The choices to apply, or why not. / 適用する選択、または回答しない理由
 */
export function judgeDelegationEligibility(input: EligibilityInput): Eligibility {
  const { content, shadow, task } = input;
  const block = parseQuestionOptionsBlock(content);
  // NOTE: Parsed before the kind: without the options block the kind cannot be known.
  if (!block || block.questions.length === 0)
    return { ok: false, reason: 'unparseable', category: null };
  const categories = block.questions.map((q) =>
    categorizeQuestion({
      questionId: q.id,
      pauseCause: input.pauseCause,
      questionKind: input.questionKind,
      optionCount: q.options.length,
      recommended: q.recommended,
    }),
  );
  const category = categorizeRecord(categories, input.questionKind);
  const no = (reason: ExclusionReason): Eligibility => ({ ok: false, reason, category });

  // A mixed question is judged by the kinds in it, never by `mixed` itself.
  if (categories.some((c) => !APPLICABLE_KINDS.has(c))) return no('kind_not_delegable');
  if (categories.some((c) => !input.activeKinds.has(c))) return no('kind_disabled');
  const causeOk =
    input.pauseCause === 'criteria_review_question' ||
    (input.pauseCause === 'file_saved:question' && input.questionKind === 'execution_continuation');
  if (!causeOk) return no('cause_not_allowed');
  // NOTE: A criteria rewrite that changes or drops a criterion carries no recommendation on
  // purpose (task 2058), so the timeout holds it. The operator let ラピ answer it from its own
  // draft (2026-12-28): its draft agreed with the person in 7 of the 9 skipped in 14 days.
  const unrecommendedRewrite = (q: (typeof block.questions)[number]) =>
    input.pauseCause === 'criteria_review_question' &&
    q.id === CRITERIA_QUESTION_ID &&
    !q.recommended &&
    q.options.length >= 2;
  if (
    block.questions.some(
      (q) =>
        !unrecommendedRewrite(q) &&
        (!q.recommended || !q.options.some((o) => o.key === q.recommended)),
    )
  ) {
    return no('no_recommendation');
  }
  const options = block.questions.flatMap((q) => q.options);
  if (
    block.questions.some((q) => q.freeTextRequired) ||
    options.some((o) => o.mutatesGate === true || o.requiresOperatorAction === true)
  ) {
    return no('flagged_option');
  }
  if (questionNeedsHuman(content)) return no('needs_human');

  if (!shadow || shadow.state !== 'pending' || !shadow.variants) return no('no_shadow');
  if (shadow.questionSha256 !== sha256(content)) return no('stale_shadow');
  if (shadow.bodyTruncated) return no('truncated');
  const draft = shadow.variants.withKnowledge;
  if (draft.outcome !== 'answered') return no('shadow_escalated');
  const selections: DelegatedSelection[] = [];
  for (const q of block.questions) {
    const pick = draft.selections.find((s) => s.questionId === q.id);
    if (!pick || !q.options.some((o) => o.key === pick.selectedKey)) return no('shadow_incomplete');
    selections.push({ questionId: q.id, selectedKey: pick.selectedKey, reason: pick.reason });
  }

  if (task.autoRunExcluded) return no('excluded');
  if (task.themePaused) return no('theme_paused');
  if (task.stopping) return no('stopping');
  // Any option that would send an answer to the planner: the planner is not ラピ's to steer.
  if (
    options.some(
      (o) =>
        o.planRevision === true ||
        o.planImpact === 'criteria' ||
        o.planImpact === 'approach' ||
        hasCriteriaChanges(o),
    )
  ) {
    return no('revision_route');
  }
  // Task 2058: adopting a rewrite made from older criteria would overwrite what changed since.
  const adopts = selections.some((s) => s.questionId === 'criteria' && s.selectedKey === 'adopt');
  if (input.pauseCause === 'criteria_review_question' && adopts && !input.criteriaRevisionCurrent) {
    return no('criteria_changed');
  }
  const words = [content, ...options.flatMap((o) => [o.label, o.consequence ?? ''])].join('\n');
  const term = findExcludedTerm(words);
  if (term) return no(term);
  const kinds = DELEGATION_KINDS.filter((k) => categories.includes(k));
  return { ok: true, category, kinds, selections };
}
