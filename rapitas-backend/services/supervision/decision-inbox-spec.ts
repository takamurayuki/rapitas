/**
 * Decision inbox: spec decisions
 *
 * Unanswered questions where at least one option — recommended or not —
 * changes a gate (`mutatesGate`) or needs a person outside the workflow
 * (`requiresOperatorAction`), and questions the server marked as a human hold
 * (a heavy recommendation past the question budget). Ordinary questions are not
 * in scope.
 */
import { readHumanHoldQuestionIds } from '../workflow/plan-question-heavy-option';
import { parseQuestionOptionsBlock } from '../workflow/question-options-parser';
import type { DecisionItem, InboxStore } from './decision-inbox-types';

/**
 * The spec-decision items one question body yields.
 *
 * @param taskId - Task the question belongs to / 対象タスク
 * @param content - question.md body / 質問本文
 * @returns One item per marked question; [] for unmarked or unparseable bodies / 印のある質問ごとの項目
 */
export function specDecisionItems(taskId: number, content: string): DecisionItem[] {
  const block = parseQuestionOptionsBlock(content);
  // Unparseable means the marker cannot be read, so it is not claimed.
  if (!block) return [];
  const held = readHumanHoldQuestionIds(content);
  return block.questions
    .filter(
      (q) =>
        held.has(q.id) ||
        q.options.some((o) => o.mutatesGate === true || o.requiresOperatorAction === true),
    )
    .map((q) => ({
      taskId,
      kind: 'specDecision' as const,
      summary: q.summary,
      recommended: q.recommended,
      recommendedReason: q.recommendedReason,
    }));
}

/**
 * Collect the awaiting questions that carry a human-only marker.
 *
 * @param store - Inbox read store / 読み取りストア
 * @returns One item per marked question / 印のある質問ごとの項目
 */
export async function collectSpecDecisions(store: InboxStore): Promise<DecisionItem[]> {
  const rows = await store.findAwaitingQuestions();
  return rows.flatMap((row) => specDecisionItems(row.taskId, row.content));
}
