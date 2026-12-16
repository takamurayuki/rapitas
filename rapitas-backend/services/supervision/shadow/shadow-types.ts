/**
 * shadow-types
 *
 * The shape of one shadow answer row (what ラピ would have answered to one
 * question pause, never applied) and the DB slices the shadow modules use.
 * Types and constants only; no I/O.
 */
import type { InvalidChoice } from '../../assistant/evidence/choice-format';
import type {
  DeviationReplacement,
  DeviationSource,
} from '../../assistant/evidence/recommendation-guard';
import type { AnswerRecordReadDb, TransitionRow } from '../answer-records/answer-record-collect';
import type { AnswerRecordTx } from '../answer-records/answer-record-store';
import type { RecordCategory } from '../answer-records/answer-record-types';

/** `AssistantAction.capabilityId` of a shadow answer row. */
export const SHADOW_ANSWER_CAPABILITY = 'supervision.shadow-answer';
/**
 * Question body bound of a shadow draft. Larger than the answer entry's default
 * because criteria questions carry their findings and rewrite in the body.
 */
export const SHADOW_BODY_MAX_CHARS = 20_000;
/** Stored length of a draft's text. */
export const SHADOW_TEXT_MAX_CHARS = 2_000;
/** Wait after the last answer transition, so the answer's writes are complete. */
export const JUDGE_SETTLE_MS = 2 * 60_000;

/** An answer appended to question.md (`## 回答`, optionally with a label). */
export const ANSWER_HEADING = /^#{1,3}[^\S\r\n]*回答[^\S\r\n]*(?:[（(][^\r\n]*)?\r?$/m;

/** `pending` waits for the operator; the other three are final. */
export type ShadowState = 'pending' | 'judged' | 'missed' | 'closed';
export type VerdictValue = 'match' | 'mismatch' | 'indeterminate';
export type ShadowVariantName = 'withKnowledge' | 'withoutKnowledge';
/** Why a row will never be judged. */
export type ShadowClosedReason = 'task_missing' | 'auto_answered' | 'superseded';

/** Why the question text of a missed pause cannot be read as it was before the answer. */
export type PreAnswerError =
  | 'ambiguous_version'
  | 'no_version'
  | 'empty'
  | 'answer_included'
  | 'broken_options'
  | 'question_replaced';

/** One draft answer of ラピ. */
export interface ShadowVariant {
  outcome: 'answered' | 'escalate';
  /** Escalation reason; null when answered. */
  reason: string | null;
  selections: { questionId: string; selectedKey: string; reason: string }[];
  /** The decision text or free-text draft, at most {@link SHADOW_TEXT_MAX_CHARS}. */
  text: string;
  /** Only with `invalid_choice`; rows stored before task 1793 lack it. */
  invalidChoice?: InvalidChoice;
  /** Departures from the recommendation that were kept, with their source (task 1934). */
  deviationSources?: DeviationSource[];
  /** Departures replaced by the recommendation for lack of a source; keeps the original choice. */
  deviationReplacements?: DeviationReplacement[];
  /** Why the operational facts were not given to this draft; absent when they were. */
  operationalFactsUnavailable?: string;
}

export interface ShadowVerdict {
  verdict: VerdictValue;
  reason: string | null;
}

/** Who moved off the recommended option on one question. */
export type DeviationKind =
  | 'match'
  | 'operator_deviated'
  | 'rapi_deviated'
  | 'both_deviated'
  | 'no_recommendation';

/** One question of a judged draft: both choices, the recommendation and the kind. */
export interface QuestionDeviation {
  questionId: string;
  /** ラピ's key; null when the draft escalated. */
  rapi: string | null;
  /** The operator's key. */
  actual: string;
  /** Recommended key; null when the question had none. */
  recommended: string | null;
  kind: DeviationKind;
}

/** Stored as `AssistantAction.resultJson`, one row per question pause. */
export interface ShadowRow {
  version: 1;
  /** `pause:<pause transition id>`, the same key as the answer record. */
  key: string;
  taskId: number;
  pauseTransitionId: number;
  pausedAt: string;
  state: ShadowState;
  questionSha256: string | null;
  questionIds: string[];
  category: RecordCategory | null;
  freeText: boolean;
  needsHuman: boolean;
  bodyTruncated: boolean;
  variants: Record<ShadowVariantName, ShadowVariant> | null;
  verdicts: Record<ShadowVariantName, ShadowVerdict> | null;
  closedReason: ShadowClosedReason | null;
  answeredAt: string | null;
  judgedAt: string | null;
  /** Per question kinds of a judged row; absent on rows judged before task 1933. */
  deviations?: Record<ShadowVariantName, QuestionDeviation[]>;
  /** True when the drafts were made after the operator's answer. */
  backfilled?: boolean;
  /** Set on a missed row that will never be drafted. */
  preAnswerError?: PreAnswerError;
}

/** The AssistantAction columns the shadow modules read. */
export interface ShadowActionRow {
  id: number;
  argumentsJson: string | null;
  resultJson: string | null;
}

interface ShadowTaskRow {
  id: number;
  workflowStatus: string | null;
  themeId: number | null;
}

/** The transaction-scoped slice; a superset of the answer-record store's. */
export interface ShadowTx extends AnswerRecordTx {
  assistantAction: AnswerRecordTx['assistantAction'] & {
    findMany(args: unknown): Promise<ShadowActionRow[]>;
  };
  task: { findUnique(args: unknown): Promise<ShadowTaskRow | null> };
  workflowTransition: { findMany(args: unknown): Promise<TransitionRow[]> };
  workflowFile: { findFirst(args: unknown): Promise<{ content: string } | null> };
}

/** The slice of the Prisma client the shadow modules use. */
export interface ShadowDb extends AnswerRecordReadDb {
  $transaction<T>(fn: (tx: ShadowTx) => Promise<T>): Promise<T>;
  assistantAction: {
    findMany(args: unknown): Promise<ShadowActionRow[]>;
    updateMany(args: unknown): Promise<{ count: number }>;
  };
  task: AnswerRecordReadDb['task'] & {
    findMany(args: unknown): Promise<ShadowTaskRow[]>;
    findUnique(args: unknown): Promise<ShadowTaskRow | null>;
  };
}
