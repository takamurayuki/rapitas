/**
 * shadow-compare
 *
 * Pure rules: the verdict of one shadow draft against the operator's answer,
 * the match rate per question kind and per knowledge variant, and whether a
 * kind could be delegated. NOT responsible for reading or writing the DB, and
 * nothing here switches delegation on.
 */
import type {
  AnswerOutcome,
  AnswerRecord,
  RecordCategory,
} from '../answer-records/answer-record-types';
import { deviationsOf } from './shadow-deviation';
import type { ShadowRow, ShadowVariant, ShadowVariantName, ShadowVerdict } from './shadow-types';

/** Judged pauses a kind is rated on. */
export const DELEGATION_WINDOW = 20;
/** 90% of the window. */
const DELEGATION_MIN_MATCHES = 18;
/** Kinds a delegation stage exists for; listed even with no rows. */
const DELEGABLE_KINDS: RecordCategory[] = [
  'criteria_adoption',
  'design_choice',
  'purpose_free_text',
];

/**
 * Verdict of one draft. Rules are applied top-down; the first match wins.
 *
 * @param row - What the draft was made from. / 影の回答の材料
 * @param variant - The draft. / 回答案
 * @param record - The operator's answer record. / オペレーターの回答の記録
 * @returns Match, mismatch or indeterminate with its reason. / 判定
 */
export function judgeVariant(
  row: Pick<ShadowRow, 'freeText' | 'bodyTruncated' | 'questionIds'>,
  variant: ShadowVariant,
  record: Pick<AnswerRecord, 'questions'>,
): ShadowVerdict {
  const unsure = (reason: string): ShadowVerdict => ({ verdict: 'indeterminate', reason });
  if (row.freeText) return unsure('free_text');
  if (row.bodyTruncated) return unsure('body_truncated');
  const questions = record.questions;
  if (questions) {
    const ids = new Set(questions.map((q) => q.id));
    if (ids.size !== row.questionIds.length || !row.questionIds.every((id) => ids.has(id))) {
      return unsure('question_changed');
    }
  }
  // An escalation counts against ラピ: after delegation nobody would answer it.
  if (variant.outcome === 'escalate') return { verdict: 'mismatch', reason: 'escalated' };
  if (!questions || questions.length === 0 || questions.some((q) => q.selectedKey === null)) {
    return unsure('answer_unreadable');
  }
  const picked = new Map(variant.selections.map((s) => [s.questionId, s.selectedKey]));
  const same = questions.every((q) => picked.get(q.id) === q.selectedKey);
  return { verdict: same ? 'match' : 'mismatch', reason: null };
}

/**
 * The row fixed as judged: both drafts against the operator's answer.
 *
 * @param row - Row being judged. / 判定する行
 * @param variants - Both drafts. / 2案
 * @param record - The operator's answer record. / オペレーターの回答の記録
 * @param now - Judging time. / 判定の時刻
 * @returns The judged row. / 判定済みの行
 */
export function judgedRow(
  row: ShadowRow,
  variants: NonNullable<ShadowRow['variants']>,
  record: Pick<AnswerRecord, 'questions' | 'answeredAt'>,
  now: Date,
): ShadowRow {
  const verdicts = {
    withKnowledge: judgeVariant(row, variants.withKnowledge, record),
    withoutKnowledge: judgeVariant(row, variants.withoutKnowledge, record),
  };
  const withK = deviationsOf(variants.withKnowledge, verdicts.withKnowledge, record);
  const without = deviationsOf(variants.withoutKnowledge, verdicts.withoutKnowledge, record);
  return {
    ...row,
    state: 'judged',
    variants,
    verdicts,
    // An indeterminate draft is stored as [] so the other one keeps its kinds;
    // the count skips a variant whose verdict is indeterminate anyway.
    ...(withK || without
      ? { deviations: { withKnowledge: withK ?? [], withoutKnowledge: without ?? [] } }
      : {}),
    answeredAt: record.answeredAt,
    judgedAt: now.toISOString(),
  };
}

/** Why a kind cannot be delegated. */
export type DelegationBlocker =
  | 'excluded_kind'
  | 'unreadable_rows'
  | 'too_few'
  | 'low_rate'
  | 'bad_outcome';

export interface Rate {
  matches: number;
  total: number;
}

export interface CategorySummary extends Rate {
  category: RecordCategory;
  delegable: boolean;
  blocker: DelegationBlocker | null;
}

export interface ShadowSummary {
  categories: CategorySummary[];
  knowledge: Record<ShadowVariantName, Rate>;
  counts: {
    judged: number;
    pending: number;
    missed: number;
    closed: number;
    needsHuman: number;
    indeterminate: number;
    unreadable: number;
  };
  /** Escalations of both variants by reason. */
  escalations: Record<string, number>;
}

const decided = (row: ShadowRow, name: ShadowVariantName) => {
  const v = row.verdicts?.[name].verdict;
  return v === 'match' || v === 'mismatch';
};

const rate = (rows: ShadowRow[], name: ShadowVariantName): Rate => {
  const list = rows.filter((r) => decided(r, name));
  return {
    matches: list.filter((r) => r.verdicts?.[name].verdict === 'match').length,
    total: list.length,
  };
};

/**
 * The newest judged pauses of one kind, rated on the draft with knowledge.
 * A miss whose outcome cannot be confirmed as good counts as a bad one.
 */
function rateCategory(
  category: RecordCategory,
  rows: ShadowRow[],
  outcomes: Map<string, AnswerOutcome>,
  unreadable: number,
): CategorySummary {
  const window = rows
    .filter((r) => r.category === category && decided(r, 'withKnowledge'))
    .sort(
      (a, b) =>
        (b.answeredAt ?? '').localeCompare(a.answeredAt ?? '') ||
        b.pauseTransitionId - a.pauseTransitionId,
    )
    .slice(0, DELEGATION_WINDOW);
  const { matches, total } = rate(window, 'withKnowledge');
  const badMiss = window.some((r) => {
    if (r.verdicts?.withKnowledge.verdict !== 'mismatch') return false;
    const o = outcomes.get(r.key);
    return !o || o.reQuestioned !== false || o.bounceCount !== 0;
  });
  const blocker: DelegationBlocker | null = !DELEGABLE_KINDS.includes(category)
    ? 'excluded_kind'
    : unreadable > 0
      ? 'unreadable_rows'
      : total < DELEGATION_WINDOW
        ? 'too_few'
        : matches < DELEGATION_MIN_MATCHES
          ? 'low_rate'
          : badMiss
            ? 'bad_outcome'
            : null;
  return { category, matches, total, delegable: blocker === null, blocker };
}

/**
 * Aggregate the stored rows. Pauses that need a person stay out of every rate.
 *
 * @param rows - Stored shadow rows. / 影の回答の行
 * @param outcomes - Outcome of the operator's answer per row key. / 回答のあとの結果
 * @param unreadable - Rows that could not be parsed. / 読めない行の件数
 * @returns Rates, delegation judgements and counts. / 集計
 */
export function summarizeShadow(
  rows: ShadowRow[],
  outcomes: Map<string, AnswerOutcome>,
  unreadable = 0,
): ShadowSummary {
  const judged = rows.filter((r) => r.state === 'judged');
  const rated = judged.filter((r) => !r.needsHuman);
  const kinds = new Set<RecordCategory>(DELEGABLE_KINDS);
  for (const r of rated) if (r.category) kinds.add(r.category);
  const escalations: Record<string, number> = {};
  for (const r of rows) {
    for (const v of r.variants ? Object.values(r.variants) : []) {
      if (v.outcome !== 'escalate') continue;
      const reason = v.reason ?? 'unknown';
      escalations[reason] = (escalations[reason] ?? 0) + 1;
    }
  }
  const state = (s: ShadowRow['state']) => rows.filter((r) => r.state === s).length;
  return {
    categories: [...kinds].map((k) => rateCategory(k, rated, outcomes, unreadable)),
    knowledge: {
      withKnowledge: rate(rated, 'withKnowledge'),
      withoutKnowledge: rate(rated, 'withoutKnowledge'),
    },
    counts: {
      judged: judged.length,
      pending: state('pending'),
      missed: state('missed'),
      closed: state('closed'),
      needsHuman: rows.filter((r) => r.needsHuman).length,
      indeterminate: rated.filter((r) => !decided(r, 'withKnowledge')).length,
      unreadable,
    },
    escalations,
  };
}
