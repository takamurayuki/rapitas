/**
 * Question Timeout Classify
 *
 * Pure decision of what the question-timeout pass does with one question that
 * waited past the configured time (task 1654): adopt its recommendation, hold
 * the task (no choosable recommendation), or leave it waiting and notify once
 * (a human must decide). Not responsible for any read or write.
 *
 * NOTE: Separate from isQuestionBlockEligibleForAutoAnswer on purpose — that
 * check is shared with the question-budget gates (plan-question-auto-adopt,
 * plan-question-budget-gate), whose rules must not change with this one.
 */
import { questionNeedsHuman } from '../../supervision/decision-inbox-question';
import { findProtectedPathMentions, findProtectedPlanPaths } from '../protected-plan-paths';
import { findHeavyRecommendations } from '../plan-question-heavy-option';
import { hasCriteriaChanges, judgeCriteriaAutoAdopt } from '../question-criteria-changes';
import {
  parseQuestionOptionsBlock,
  type ParsedQuestionBlock,
  type ParsedQuestionOption,
} from '../question-options-parser';
import type { QuestionHoldReason } from './question-hold-record';
import { readQuestionMetadata } from '../question-kind-resolver';
import { VERIFY_ROUNDS_QUESTION_CAUSE } from '../verify-rounds-causes';
import {
  PLAN_DECISION_QUESTION_CAUSE,
  PLAN_DECISION_QUESTION_ID,
} from '../plan-decision/plan-decision-causes';
import {
  readTimeoutFileSplitChoice,
  isFileSplitQuestion,
  type FileSplitPause,
} from '../task-fit/file-split/file-split-timeout-keep';

/** Adoptions per task before the pass stops adopting (the 1403 spin is why a cap exists). */
export const MAX_AUTO_ADOPTIONS_PER_TASK = 5;

/** Why a question is left for a human. */
export type QuestionNotifyReason =
  | 'theme_stopped'
  | 'protected_path'
  | 'marked'
  | 'no_reason'
  | 'override_hold'
  | 'already_excluded'
  | 'file_split_human_required'
  | 'file_split_apply_failed'
  | 'plan_decision_human_required'
  | 'plan_decision_apply_failed';

type DedicatedChoice =
  | { kind: 'file_split'; choice: 'keep' | 'split' | 'revise' }
  | { kind: 'plan_decision'; choice: 'keep' | 'revise' };

/** What to do with one stale question. */
export type StaleQuestionDecision =
  | { action: 'adopt'; block: ParsedQuestionBlock; dedicated?: DedicatedChoice }
  | { action: 'hold'; reason: QuestionHoldReason }
  | { action: 'notify'; reason: QuestionNotifyReason; paths?: string[] };

/** Input of {@link classifyStaleQuestion}. */
export interface ClassifyStaleQuestionInput {
  /** 最新の停止記録。 */
  pause?: FileSplitPause;
  /** question.md body. / 質問の本文 */
  content: string;
  /** Theme auto-run is stopped (ThemeAutoRun.enabled=false). / テーマの自動実行が停止中か */
  themeAutoRunStopped: boolean;
  /** Lifetime `question_auto_adopted` rows of the task. / これまでの自動採用の件数 */
  adoptedCount: number;
  /** A failing gate only a human override can clear. / 人の上書きでしか解けないゲートが落ちているか */
  overrideHold: boolean;
  /** The task's current acceptance criteria, normalised. / 現在の完了条件 */
  acceptanceCriteria?: string[];
}

/** Recommended option of a question, when the key names one of its options. */
function recommendedOption(
  q: ParsedQuestionBlock['questions'][number],
): ParsedQuestionOption | undefined {
  return q.recommended ? q.options.find((o) => o.key === q.recommended) : undefined;
}

/**
 * A recommendation a human must take: operator work, a gate change, or a plan
 * change. A plan change that states its criteria rewrite is judged on that
 * rewrite instead (task 2059).
 */
function isMarked(option: ParsedQuestionOption): boolean {
  return (
    option.requiresOperatorAction === true ||
    option.mutatesGate === true ||
    (option.planRevision === true && !hasCriteriaChanges(option))
  );
}

export function isPlanDecisionTimeoutQuestion(
  block: ParsedQuestionBlock | null,
  pause?: FileSplitPause,
): boolean {
  return (
    pause?.cause === PLAN_DECISION_QUESTION_CAUSE ||
    !!block?.questions.some((q) => q.id === PLAN_DECISION_QUESTION_ID)
  );
}

function readPlanDecisionChoice(block: ParsedQuestionBlock, pause?: FileSplitPause) {
  const [q] = block.questions;
  if (
    pause?.cause !== PLAN_DECISION_QUESTION_CAUSE ||
    pause.fromStatus !== 'plan_created' ||
    block.questions.length !== 1 ||
    q.id !== PLAN_DECISION_QUESTION_ID ||
    new Set(q.options.map((option) => option.key)).size !== q.options.length
  )
    return;
  const { previousStatus, planHash, decisionsHash } = readQuestionMetadata(pause.metadata);
  if (
    previousStatus !== 'plan_created' ||
    ![planHash, decisionsHash].every(
      (hash) => typeof hash === 'string' && /^[a-f0-9]{64}$/.test(hash),
    )
  )
    return;
  if (q.recommended === 'keep' || q.recommended === 'revise') return q.recommended;
}

/**
 * Protected paths anywhere in the question (F1 of the task 1654 bounce): the
 * plan reader (it stops at a changed-files section), the whole body, and the
 * parsed option strings — inside the JSON text a Windows path is escaped
 * (two backslashes per separator), so only the parsed value reads as a path.
 */
function protectedPathsOf(content: string, block: ParsedQuestionBlock | null): string[] {
  const strings = (block?.questions ?? []).flatMap((q) => [
    q.summary,
    q.recommendedReason,
    ...q.options.flatMap((o) => [o.label, o.consequence ?? '']),
  ]);
  return [
    ...new Set([
      ...findProtectedPlanPaths(content),
      ...findProtectedPathMentions(content),
      ...findProtectedPathMentions(strings.join('\n')),
    ]),
  ];
}

/**
 * Decide what to do with a question that waited past the configured time.
 * The first matching rule wins, in this order: stopped theme, protected path
 * or schema, unparsable, free text / no recommendation, marked or
 * person-only question, empty reason, adoption cap, override-only gate, adopt.
 *
 * @param input - Question and the facts read for it / 質問と判定材料
 * @returns The decision / 判定結果
 */
export function classifyStaleQuestion(input: ClassifyStaleQuestionInput): StaleQuestionDecision {
  if (input.themeAutoRunStopped) return { action: 'notify', reason: 'theme_stopped' };
  // Task 2061: the look of a project is only ever a person's choice — notify, never hold.
  if (input.pause?.cause === 'visual_direction_question') {
    return { action: 'notify', reason: 'marked' };
  }

  // Protected paths and prisma/schema/ are decided by a human, even when the
  // question could not be adopted anyway (d3: such a question keeps waiting).
  const block = parseQuestionOptionsBlock(input.content);
  // NOTE: task 1953 — the many-rounds question quotes earlier rejection reasons, which name files
  // (often protected ones) the person is not being asked to approve; only its options are read.
  const scanned =
    input.pause?.cause === VERIFY_ROUNDS_QUESTION_CAUSE
      ? input.content.slice(Math.max(0, input.content.indexOf('```json:options')))
      : input.content;
  const paths = protectedPathsOf(scanned, block);
  if (paths.length > 0) return { action: 'notify', reason: 'protected_path', paths };

  if (!block) return { action: 'hold', reason: 'unparsable' };

  if (block.questions.some((q) => q.freeTextRequired))
    return { action: 'hold', reason: 'free_text' };
  if (block.questions.some((q) => !recommendedOption(q))) {
    return { action: 'hold', reason: 'no_recommendation' };
  }
  // Task 1537: what the decision inbox leaves to a person (a marker on ANY option, a human
  // hold, a security intake question) is never closed by a timeout either.
  const recommended = block.questions.map((q) => recommendedOption(q) as ParsedQuestionOption);
  if (questionNeedsHuman(scanned) || recommended.some(isMarked)) {
    return { action: 'notify', reason: 'marked' };
  }
  // Task 2059: never adopt an answer the criteria would then disagree with, nor a heavy rewrite.
  const heavy = findHeavyRecommendations(block).map((h) => h.questionId);
  if (
    !judgeCriteriaAutoAdopt(recommended, input.acceptanceCriteria ?? []) ||
    block.questions.some((q, i) => heavy.includes(q.id) && hasCriteriaChanges(recommended[i]))
  ) {
    return { action: 'notify', reason: 'marked' };
  }
  let dedicated: DedicatedChoice | undefined;
  if (isFileSplitQuestion(block, input.pause)) {
    const choice = readTimeoutFileSplitChoice(block, input.pause);
    if (!choice) return { action: 'notify', reason: 'file_split_human_required' };
    dedicated = { kind: 'file_split', choice };
  } else if (isPlanDecisionTimeoutQuestion(block, input.pause)) {
    const choice = readPlanDecisionChoice(block, input.pause);
    if (!choice) return { action: 'notify', reason: 'plan_decision_human_required' };
    dedicated = { kind: 'plan_decision', choice };
  }
  if (
    recommended.some((option) => {
      if (hasCriteriaChanges(option)) return false;
      const impact = option.planImpact;
      return (
        impact === 'criteria' ||
        (impact === 'approach' && (!dedicated || dedicated.choice === 'keep'))
      );
    })
  )
    return { action: 'notify', reason: 'marked' };
  if (block.questions.some((q) => !q.recommendedReason.trim())) {
    return { action: 'notify', reason: 'no_reason' };
  }
  if (input.adoptedCount >= MAX_AUTO_ADOPTIONS_PER_TASK) {
    return { action: 'hold', reason: 'auto_adopt_cap' };
  }
  if (input.overrideHold) return { action: 'notify', reason: 'override_hold' };
  return { action: 'adopt', block, ...(dedicated && { dedicated }) };
}
