/**
 * ask-rapi-eligibility
 *
 * Whether ラピ may answer a question an implementer asks in the middle of its
 * run (task 1605), and whether ラピ's answer may be handed back. The structural
 * conditions and the word check are those of the delegation (1746,
 * delegation-exclusion.ts) minus the ones about a pause and its shadow row,
 * plus the running-implementer conditions and the per-execution limit. Pure;
 * the caller reads the DB. Anything that cannot be confirmed is a refusal.
 */
import {
  parseQuestionOptionsBlock,
  type ParsedQuestionBlock,
} from '../../workflow/question-options-parser';
import { hasCriteriaChanges } from '../../workflow/question-criteria-changes';
import { categorizeQuestion, categorizeRecord } from '../answer-records/question-category';
import type {
  AnswerRecordQuestion,
  AskRapiOutcome,
  AskRapiReason,
  RecordCategory,
} from '../answer-records/answer-record-types';
import { questionNeedsHuman } from '../decision-inbox-question';
import { findExcludedTerm } from '../delegation/delegation-exclusion-terms';
import { APPLICABLE_KINDS } from '../delegation/delegation-policy';

/** Questions one execution may ask; the next one goes to question.md (decision d3). */
export const MAX_ASKS_PER_EXECUTION = 3;
/** How long ラピ has to answer one question. */
export const ASK_RAPI_TIMEOUT_MS = 120_000;
/**
 * Statuses a task has while its implementer runs: `in_progress` is written only
 * after the run ends, so a running implementer usually sees one of the others.
 */
const IMPLEMENTING_STATUSES: ReadonlySet<string> = new Set([
  'research_done',
  'plan_approved',
  'in_progress',
]);
/** AgentSession.mode of an implementer run. */
const IMPLEMENTER_ROLE = 'workflow-implementer';

/** What one mid-run question is judged from. */
export interface AskEligibilityInput {
  /** Kinds listed at start-up whose newest state is `active`. */
  activeKinds: ReadonlySet<string>;
  /** The question, written as a question.md would be. */
  content: string;
  task: {
    workflowStatus: string | null;
    autoRunExcluded: boolean;
    themePaused: boolean;
    stopping: boolean;
  };
  /** The task's latest execution when it is running; null otherwise. */
  runningExecutionId: number | null;
  /** AgentSession.mode of that running execution; null when none or not recorded. */
  runningExecutionRole: string | null;
  /** Questions already accepted from that execution, refusals included. */
  askCount: number;
}

export type AskEligibility =
  | { ok: true; category: RecordCategory; block: ParsedQuestionBlock }
  | { ok: false; reason: AskRapiReason; category: RecordCategory | null };

/**
 * Judge one mid-run question. Conditions are checked in a fixed order; the first
 * failure is the reason.
 *
 * @param input - The question, the task's state and the execution's count. / 質問とタスクの状態
 * @returns The parsed block to ask about, or why not. / 聞いてよい質問、または断る理由
 */
export function judgeAskEligibility(input: AskEligibilityInput): AskEligibility {
  const { content, task } = input;
  const block = parseQuestionOptionsBlock(content);
  // NOTE: Same order as delegation-exclusion.ts:78 — without the block the kind cannot be known.
  if (!block || block.questions.length === 0)
    return { ok: false, reason: 'unparseable', category: null };
  const questionKind = block.kind ?? null;
  const category = categorizeRecord(
    block.questions.map((q) =>
      categorizeQuestion({
        questionId: q.id,
        // No pause exists: the kind is read from the questions themselves.
        pauseCause: null,
        questionKind,
        optionCount: q.options.length,
        recommended: q.recommended,
      }),
    ),
    questionKind,
  );
  const no = (reason: AskRapiReason): AskEligibility => ({ ok: false, reason, category });

  // NOTE: Copied from delegation-exclusion.ts:94-139, minus no_shadow/stale_shadow/truncated
  // (a mid-run question has no pause and no shadow row). That file is not shared, so
  // the demotion and the post-pause delegation stay untouched (plan, 申し送り 1).
  if (!APPLICABLE_KINDS.has(category)) return no('kind_not_delegable');
  if (!input.activeKinds.has(category)) return no('kind_disabled');
  if (questionKind !== 'execution_continuation') return no('cause_not_allowed');
  if (
    block.questions.some((q) => !q.recommended || !q.options.some((o) => o.key === q.recommended))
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
  if (task.autoRunExcluded) return no('excluded');
  if (task.themePaused) return no('theme_paused');
  if (task.stopping) return no('stopping');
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
  const words = [content, ...options.flatMap((o) => [o.label, o.consequence ?? ''])].join('\n');
  const term = findExcludedTerm(words);
  if (term) return no(term);
  // Decision d1: only a running implementer asks. The status alone cannot tell it from the
  // planner (both run at `research_done`), so the role of the running session decides.
  if (!IMPLEMENTING_STATUSES.has(task.workflowStatus ?? '')) return no('not_implementer_phase');
  // NOTE: Before the role check — with nothing running there is no role to judge.
  if (input.runningExecutionId === null) return no('no_running_execution');
  if (input.runningExecutionRole !== IMPLEMENTER_ROLE) return no('not_implementer_phase');
  if (input.askCount >= MAX_ASKS_PER_EXECUTION) return no('ask_limit_reached');
  return { ok: true, category, block };
}

/** ラピ's reply as {@link checkRapiAnswer} reads it (a RapiAnswer slice). */
export interface RapiReply {
  outcome: 'answered' | 'escalate';
  reason?: string;
  selections: Array<{ questionId: string; selectedKey: string; reason: string }>;
}

/** Input of {@link checkRapiAnswer}. */
export interface AnswerCheckInput {
  block: ParsedQuestionBlock;
  reply: RapiReply;
  /** Why the task or kind no longer allows an answer, from the re-read just before; null when unchanged. */
  recheck: AskRapiReason | null;
  now: Date;
  deadlineAt: Date;
}

export type AnswerCheck =
  | {
      ok: true;
      selections: Array<{ questionId: string; selectedKey: string; reason: string }>;
      matchedRecommendation: boolean;
    }
  | { ok: false; outcome: Exclude<AskRapiOutcome, 'pending' | 'answered'>; reason: AskRapiReason };

const UNAVAILABLE = new Set(['model_unavailable', 'lessons_unavailable', 'evidence_unavailable']);
const REFUSED_ESCALATIONS = new Set(['needs_human', 'no_options_block', 'invalid_choice']);

/**
 * Whether ラピ's answer may be handed to the implementer: answered, one valid
 * choice for every question and nothing else, the task and kind unchanged, and
 * before the deadline. A choice other than the recommendation is accepted, as
 * the delegation accepts it (delegation-exclusion.ts:117-124); it is recorded.
 *
 * @param input - The question, ラピ's reply, the re-check and the clock. / 質問・回答・再確認・時刻
 * @returns The choices to hand over, or how the question ends instead. / 渡す選択、または終わり方
 */
export function checkRapiAnswer(input: AnswerCheckInput): AnswerCheck {
  const { block, reply } = input;
  if (reply.outcome !== 'answered') {
    const r = reply.reason ?? '';
    if (UNAVAILABLE.has(r))
      return { ok: false, outcome: 'unavailable', reason: r as AskRapiReason };
    return {
      ok: false,
      outcome: 'refused',
      reason: (REFUSED_ESCALATIONS.has(r) ? r : 'needs_human') as AskRapiReason,
    };
  }
  const ids = new Set(block.questions.map((q) => q.id));
  if (reply.selections.some((s) => !ids.has(s.questionId)))
    return { ok: false, outcome: 'refused', reason: 'answer_invalid_choice' };
  const selections: Array<{ questionId: string; selectedKey: string; reason: string }> = [];
  for (const q of block.questions) {
    const picks = reply.selections.filter((s) => s.questionId === q.id);
    if (picks.length !== 1) return { ok: false, outcome: 'refused', reason: 'answer_incomplete' };
    if (!q.options.some((o) => o.key === picks[0].selectedKey))
      return { ok: false, outcome: 'refused', reason: 'answer_invalid_choice' };
    selections.push(picks[0]);
  }
  if (input.recheck) return { ok: false, outcome: 'refused', reason: input.recheck };
  if (input.now.getTime() > input.deadlineAt.getTime())
    return { ok: false, outcome: 'timed_out', reason: 'deadline_passed' };
  const matchedRecommendation = block.questions.every(
    (q) => selections.find((s) => s.questionId === q.id)?.selectedKey === q.recommended,
  );
  return { ok: true, selections, matchedRecommendation };
}

/**
 * The questions in the answer-record shape, with the chosen keys when given.
 *
 * @param block - Parsed question block. / 質問ブロック
 * @param selections - Chosen keys; omit when not answered. / 選んだキー
 * @returns Record questions. / 記録の質問
 */
export function toRecordQuestions(
  block: ParsedQuestionBlock,
  selections: Array<{ questionId: string; selectedKey: string }> = [],
): AnswerRecordQuestion[] {
  return block.questions.map((q) => {
    const selectedKey = selections.find((s) => s.questionId === q.id)?.selectedKey ?? null;
    return {
      id: q.id,
      summary: q.summary,
      category: categorizeQuestion({
        questionId: q.id,
        pauseCause: null,
        questionKind: block.kind ?? null,
        optionCount: q.options.length,
        recommended: q.recommended,
      }),
      options: q.options.map((o) => ({
        key: o.key,
        label: o.label,
        mutatesGate: o.mutatesGate === true,
        requiresOperatorAction: o.requiresOperatorAction === true,
      })),
      recommended: q.recommended ? q.recommended : null,
      selectedKey,
      selectionSource: selectedKey ? 'selections' : null,
    };
  });
}
