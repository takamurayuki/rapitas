/**
 * answer-record-types
 *
 * The shape of one answer record: what an operator (a person or the supervisor
 * answering on their behalf) answered to one question pause, and what happened
 * after. Stored as `AssistantAction.resultJson` under {@link ANSWER_RECORD_CAPABILITY}.
 * Types and constants only; no I/O.
 */

/** `AssistantAction.capabilityId` of an answer record. */
export const ANSWER_RECORD_CAPABILITY = 'supervision.answer-record';
/** `metadata.sourceLabel` of an answer given by the supervisor on the user's behalf. */
export const PROXY_LABEL = 'オペレーター代理回答';
/** `metadata.source` of a plan revision requested by such a proxy answer. */
export const PROXY_REVISION_SOURCE = 'オペレーター';
/** `metadata.source` of a plan revision requested by a person's answer. */
export const HUMAN_REVISION_SOURCE = 'ユーザー';
/** Marker in a label/source that means the answer was adopted automatically. */
export const AUTO_ADOPT_MARKER = '自動採用';

/** Transition causes that carry an operator's answer. */
export const ANSWER_CAUSES = [
  'question_resolved',
  'intake_question_answered',
  'plan_revision_requested',
  'task_fit_split_declined',
] as const;
export type AnswerCause = (typeof ANSWER_CAUSES)[number];

/** Who gave the answer. Automatic adoptions are never recorded. */
export type AnsweredBy = 'human' | 'proxy' | 'unknown';

/** The kind of one question, as the delegation stages are cut. */
export type QuestionCategory =
  | 'criteria_adoption'
  | 'design_choice'
  | 'purpose_free_text'
  | 'other'
  | 'unknown';
/** The kind of a whole record: one question kind, or `mixed`. */
export type RecordCategory = QuestionCategory | 'mixed';

/** How the chosen option was known. */
export type SelectionSource = 'selections' | 'key' | 'label' | 'instruction';

/** Why a field could not be recovered. */
export type UnknownReason =
  | 'answer_version_ambiguous'
  | 'answer_body_unrecoverable'
  | 'no_prior_version'
  | 'no_options_block'
  | 'no_selection'
  | 'task_missing';

/** One option as it was offered. */
export interface AnswerRecordOption {
  key: string;
  label: string;
  mutatesGate: boolean;
  requiresOperatorAction: boolean;
}

/** One question of the pause, with the recommended and the chosen option. */
export interface AnswerRecordQuestion {
  id: string;
  summary: string;
  category: QuestionCategory;
  options: AnswerRecordOption[];
  /** Recommended key; null when none was given. */
  recommended: string | null;
  /** Chosen key; null when it cannot be recovered or none was chosen. */
  selectedKey: string | null;
  selectionSource: SelectionSource | null;
}

/** What happened after the answer, up to the next answer of the task. */
export interface AnswerOutcome {
  /** Another question pause followed; null when unknown. */
  reQuestioned: boolean | null;
  /** Number of bounce transitions (`BOUNCE_CAUSES`) that followed; null when unknown. */
  bounceCount: number | null;
  /** A transition to `completed` followed before the next answer; null when unknown. */
  completed: boolean | null;
  /** ISO time the outcome was read. */
  observedAt: string;
}

/** One answer record (one question pause, or one pause-less answer). */
export interface AnswerRecord {
  version: 1;
  /** `pause:<pause transition id>`, else `answer:<answer transition id>`. */
  key: string;
  taskId: number;
  pauseTransitionId: number | null;
  /** Every answer transition of the pause, ascending. */
  answerTransitionIds: number[];
  /** Cause of the main answer transition. */
  answerCause: AnswerCause;
  answeredAt: string;
  answeredBy: AnsweredBy;
  category: RecordCategory;
  /** `spec_change` / `execution_continuation` / `completion_confirmation`, or null. */
  questionKind: string | null;
  /** Null when the question block cannot be read. */
  questions: AnswerRecordQuestion[] | null;
  answerText: string | null;
  reason: string | null;
  /** The person chose to keep the task whole (`task_fit_split_declined`). */
  splitDeclined: boolean;
  /** The answer was routed to a plan revision (`plan_revision_requested`). */
  revisionRequested: boolean;
  outcome: AnswerOutcome;
  /** Fields that could not be recovered and are recorded as unknown. */
  unknownFields: string[];
  /** Why each of {@link unknownFields} is unknown. */
  unknownReasons: Record<string, UnknownReason>;
}

// ---------------------------------------------------------------------------
// Mid-run questions to ラピ (task 1605). Stored under the same capability with
// the key `ask:<askId>`, so the answer records of 1603 read them as well. Kept
// apart from ANSWER_CAUSES: an ask is not a pause and no transition carries it.
// ---------------------------------------------------------------------------

/** Key prefix of a mid-run question record. */
export const ASK_RAPI_KEY_PREFIX = 'ask:';

/** Where one mid-run question ended; `pending` only until it is settled. */
export const ASK_RAPI_OUTCOMES = [
  'pending',
  'answered',
  'refused',
  'timed_out',
  'unavailable',
] as const;
export type AskRapiOutcome = (typeof ASK_RAPI_OUTCOMES)[number];

/** Why a mid-run question was not answered (eligibility, answer check, deadline, failure). */
export const ASK_RAPI_REASONS = [
  'unparseable',
  'kind_not_delegable',
  'kind_disabled',
  'cause_not_allowed',
  'no_recommendation',
  'flagged_option',
  'needs_human',
  'excluded',
  'theme_paused',
  'stopping',
  'revision_route',
  'schema',
  'protected_path',
  'new_dependency',
  'review_override',
  'irreversible',
  'undecided',
  'not_implementer_phase',
  'no_running_execution',
  'ask_limit_reached',
  'model_unavailable',
  'lessons_unavailable',
  'evidence_unavailable',
  'no_options_block',
  'invalid_choice',
  'answer_incomplete',
  'answer_invalid_choice',
  'task_state_changed',
  'deadline_passed',
  'record_failed',
  'state_unreadable',
] as const;
export type AskRapiReason = (typeof ASK_RAPI_REASONS)[number];

/** One mid-run question to ラピ and how it ended. */
export interface AskRapiRecord {
  version: 1;
  kind: 'ask_rapi';
  /** `ask:<askId>`. */
  key: string;
  taskId: number;
  /** The running `AgentExecution` the question came from; null when none was running. */
  executionId: number | null;
  /** 1-based order among the questions of the execution (refusals included). */
  askIndex: number;
  askedAt: string;
  deadlineAt: string;
  /** Null while pending. */
  finishedAt: string | null;
  questionSha256: string;
  questionKind: string | null;
  category: RecordCategory | null;
  /** The questions with `selectedKey` filled when answered; null when unreadable. */
  questions: AnswerRecordQuestion[] | null;
  outcome: AskRapiOutcome;
  reason: AskRapiReason | null;
  answeredBy: 'rapi';
  /** ラピ's decision text with its evidence; null unless answered. */
  answerText: string | null;
  /** Every choice equals the recommendation; null unless answered. */
  matchedRecommendation: boolean | null;
  /** Largest transition id of the task when asked: where the outcome window starts. */
  lastTransitionIdAtAsk: number | null;
}
