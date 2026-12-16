/**
 * shadow-deviation
 *
 * Pure rule: for each question of a judged shadow answer, who moved off the
 * recommended option (ラピ, the operator, both). NOT responsible for the verdict
 * of the whole question (judgeVariant) or for storing anything.
 */
import type { AnswerRecord } from '../answer-records/answer-record-types';
import type {
  DeviationKind,
  QuestionDeviation,
  ShadowVariant,
  ShadowVerdict,
} from './shadow-types';

/**
 * The kind of one question. Agreement wins; without a recommendation a
 * disagreement cannot be pinned on anyone.
 */
function kindOf(rapi: string | null, actual: string, recommended: string | null): DeviationKind {
  if (rapi === actual) return 'match';
  if (recommended === null) return 'no_recommendation';
  if (rapi === recommended) return 'operator_deviated';
  if (actual === recommended) return 'rapi_deviated';
  return 'both_deviated';
}

/**
 * Per question kinds of one draft against the operator's answer.
 *
 * @param variant - The draft. / 回答案
 * @param verdict - Its verdict; indeterminate has no operator answer to compare. / 判定
 * @param record - The operator's answer record. / オペレーターの回答の記録
 * @returns One entry per readable question, or undefined when indeterminate. / 問いごとの種類
 */
export function deviationsOf(
  variant: ShadowVariant,
  verdict: ShadowVerdict,
  record: Pick<AnswerRecord, 'questions'>,
): QuestionDeviation[] | undefined {
  if (verdict.verdict === 'indeterminate') return undefined;
  const picked = new Map(variant.selections.map((s) => [s.questionId, s.selectedKey]));
  const out: QuestionDeviation[] = [];
  for (const q of record.questions ?? []) {
    if (q.selectedKey === null) continue;
    // An escalated draft chose nothing, so it has no key of its own.
    const rapi = variant.outcome === 'escalate' ? null : (picked.get(q.id) ?? null);
    const recommended = q.recommended ?? null;
    out.push({
      questionId: q.id,
      rapi,
      actual: q.selectedKey,
      recommended,
      kind: kindOf(rapi, q.selectedKey, recommended),
    });
  }
  return out;
}
