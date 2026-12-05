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
import { findProtectedPathMentions, findProtectedPlanPaths } from '../protected-plan-paths';
import {
  parseQuestionOptionsBlock,
  type ParsedQuestionBlock,
  type ParsedQuestionOption,
} from '../question-options-parser';
import type { QuestionHoldReason } from './question-hold-record';
import {
  isEligibleFileSplitKeep,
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
  | 'file_split_apply_failed';

/** What to do with one stale question. */
export type StaleQuestionDecision =
  | { action: 'adopt'; block: ParsedQuestionBlock; fileSplitKeep?: true }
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
}

/** Recommended option of a question, when the key names one of its options. */
function recommendedOption(
  q: ParsedQuestionBlock['questions'][number],
): ParsedQuestionOption | undefined {
  return q.recommended ? q.options.find((o) => o.key === q.recommended) : undefined;
}

/** A recommendation a human must take: operator work, a gate change, or a plan change. */
function isMarked(option: ParsedQuestionOption): boolean {
  return (
    option.requiresOperatorAction === true ||
    option.mutatesGate === true ||
    option.planRevision === true ||
    option.planImpact === 'criteria' ||
    option.planImpact === 'approach'
  );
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
 * or schema, unparsable, free text / no recommendation, marked
 * recommendation, empty reason, adoption cap, override-only gate, adopt.
 *
 * @param input - Question and the facts read for it / 質問と判定材料
 * @returns The decision / 判定結果
 */
export function classifyStaleQuestion(input: ClassifyStaleQuestionInput): StaleQuestionDecision {
  if (input.themeAutoRunStopped) return { action: 'notify', reason: 'theme_stopped' };

  // Protected paths and prisma/schema/ are decided by a human, even when the
  // question could not be adopted anyway (d3: such a question keeps waiting).
  const block = parseQuestionOptionsBlock(input.content);
  const paths = protectedPathsOf(input.content, block);
  if (paths.length > 0) return { action: 'notify', reason: 'protected_path', paths };

  if (!block) return { action: 'hold', reason: 'unparsable' };

  if (block.questions.some((q) => q.freeTextRequired))
    return { action: 'hold', reason: 'free_text' };
  if (block.questions.some((q) => !recommendedOption(q))) {
    return { action: 'hold', reason: 'no_recommendation' };
  }
  if (block.questions.some((q) => isMarked(recommendedOption(q) as ParsedQuestionOption))) {
    return { action: 'notify', reason: 'marked' };
  }
  if (block.questions.some((q) => !q.recommendedReason.trim())) {
    return { action: 'notify', reason: 'no_reason' };
  }
  if (input.adoptedCount >= MAX_AUTO_ADOPTIONS_PER_TASK) {
    return { action: 'hold', reason: 'auto_adopt_cap' };
  }
  if (input.overrideHold) return { action: 'notify', reason: 'override_hold' };
  if (isFileSplitQuestion(block, input.pause)) {
    return isEligibleFileSplitKeep(block, input.pause)
      ? { action: 'adopt', block, fileSplitKeep: true }
      : { action: 'notify', reason: 'file_split_human_required' };
  }
  return { action: 'adopt', block };
}
