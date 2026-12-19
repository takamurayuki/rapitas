/**
 * Criteria Revision Check
 *
 * Whether the completion criteria are still the ones a criteria question was
 * asked about, before anything but a person adopts its rewrite (task 2058).
 * Not responsible for placing the hold or for writing the criteria.
 */
import {
  computeCriteriaRevision,
  type CriteriaRevisionDb,
  type StoredCriteria,
} from '../../task/task-criteria-revision';
import { readQuestionMetadata } from '../question-kind-resolver';
import { CRITERIA_OPTION, CRITERIA_QUESTION_ID } from '../research-criteria-question';
import type { StaleQuestionDecision } from './question-timeout-classify';

const CRITERIA_PAUSE_CAUSE = 'criteria_review_question';

/**
 * Whether the pause recorded a criteria version and the task still has it.
 *
 * @param metadata - Metadata of the pause transition / 停止記録の付帯情報
 * @param row - The task's criteria columns; null when unreadable / タスクの条件の列
 * @returns False when it cannot be confirmed / 確認できなければ false
 */
export function isCriteriaRevisionCurrent(
  metadata: Parameters<typeof readQuestionMetadata>[0],
  row: StoredCriteria | null,
): boolean {
  const asked = (readQuestionMetadata(metadata) as { criteriaRevision?: unknown }).criteriaRevision;
  return !!row && typeof asked === 'string' && asked === computeCriteriaRevision(row);
}

/**
 * Turn an adoption of a criteria rewrite into a hold when the criteria changed
 * since the question. A read failure throws, so the pass retries next time
 * without adopting or holding.
 *
 * @param db - Prisma client / Prismaクライアント
 * @param taskId - Task / タスクID
 * @param pause - The pause being answered / 停止記録
 * @param decision - What the classification chose / 分類の結果
 * @returns The decision, or a `criteria_changed` hold / 判定結果
 */
export async function checkCriteriaRevision(
  db: CriteriaRevisionDb,
  taskId: number,
  pause: { cause: string | null; metadata: Parameters<typeof readQuestionMetadata>[0] },
  decision: StaleQuestionDecision,
): Promise<StaleQuestionDecision> {
  if (decision.action !== 'adopt' || pause.cause !== CRITERIA_PAUSE_CAUSE) return decision;
  const adopts = decision.block.questions.some(
    (q) => q.id === CRITERIA_QUESTION_ID && q.recommended === CRITERIA_OPTION.adopt,
  );
  if (!adopts) return decision;
  const row = await db.task.findUnique({
    where: { id: taskId },
    select: { goals: true, constraints: true, acceptanceCriteria: true },
  });
  return isCriteriaRevisionCurrent(pause.metadata, row)
    ? decision
    : { action: 'hold', reason: 'criteria_changed' };
}
