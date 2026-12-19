/**
 * research-criteria-adopt
 *
 * Writes the criteria rewrite an answer to the criteria question chose
 * (「推奨の完了条件に書き換える」), and records who chose it: a person, the
 * no-reply timeout, or ラピ answering under delegation (task 1746). Split out of
 * research-criteria-review.ts for file size. NOT responsible for the question
 * itself or for the task-fit choices answered with it.
 */
import { prisma } from '../../config';
import { createLogger } from '../../config/logger';
import { writeTaskCriteria, type CriteriaWriteDb } from '../task/task-criteria-write';
import { parseSpecArray } from '../intake/spec-quality-checker';
import { CRITERIA_OPTION, CRITERIA_QUESTION_ID } from './research-criteria-question';
import {
  DELEGATION_ACTIVITY_ACTOR,
  DELEGATION_MARKER_KEY,
  parseDelegationMarker,
} from './delegated-answer-marker';

const log = createLogger('research-criteria-review');

/** Records `criteria_review_adopted`; passed in so this module does not import its caller. */
export type RecordAdopted = (taskId: number, metadata: Record<string, unknown>) => Promise<void>;

/**
 * Write the chosen rewrite when the answer picked it.
 *
 * @param taskId - Task being answered / 回答対象のタスク
 * @param questionMeta - Metadata of the criteria_review_question transition / 質問の遷移メタデータ
 * @param selections - The answer's choices / 選択結果
 * @param answerMeta - Extra metadata of the answer; a delegation mark makes ラピ the actor / 回答の追加メタデータ
 * @param recordAdopted - Records the adoption transition / 採用の遷移を記録する関数
 * @returns True when the criteria were rewritten / 書き換えた場合 true
 */
export async function adoptChosenRewrite(
  taskId: number,
  questionMeta: Record<string, unknown> | null | undefined,
  selections: { questionId: string; selectedKey: string | null }[] | undefined,
  answerMeta: Record<string, unknown> | null | undefined,
  recordAdopted: RecordAdopted,
): Promise<boolean> {
  const picked = selections?.find((s) => s.questionId === CRITERIA_QUESTION_ID);
  if (picked?.selectedKey !== CRITERIA_OPTION.adopt) return false;
  const proposed = parseSpecArray(questionMeta?.proposedCriteria);
  if (proposed.length === 0) {
    log.warn({ taskId }, '[research-criteria] adopt chosen but the question kept no rewrite');
    return false;
  }
  const mark = answerMeta ? parseDelegationMarker(answerMeta) : null;
  // NOTE: A malformed mark is still not a person's choice; it is recorded as ラピ's.
  const delegated = mark !== null;
  // Task 2058: anything but a person writes only over the version the question was asked about.
  const automatic = delegated || answerMeta?.reason === 'auto_recommended';
  const revision = questionMeta?.criteriaRevision;
  if (automatic && typeof revision !== 'string') {
    log.warn({ taskId }, '[research-criteria] the question kept no criteria version');
    return false;
  }
  const written = await writeTaskCriteria(prisma as unknown as CriteriaWriteDb, {
    taskId,
    next: { acceptanceCriteria: proposed },
    ...(automatic && { expectedCriteriaRevision: revision as string }),
    actor: delegated ? DELEGATION_ACTIVITY_ACTOR : 'user:research-criteria-review',
  });
  if (!written.ok) {
    log.warn({ taskId, reason: written.reason }, '[research-criteria] chosen rewrite refused');
    return false;
  }
  await recordAdopted(
    taskId,
    delegated
      ? {
          after: proposed,
          chosenBy: 'rapi',
          [DELEGATION_MARKER_KEY]: answerMeta?.[DELEGATION_MARKER_KEY],
        }
      : // NOTE: The no-reply timeout answers through the same path. It was recorded as a person's
        // choice, so reading "who decided" from this row was wrong (2069, 2026-12-20).
        { after: proposed, chosenBy: automatic ? 'timeout' : 'person' },
  );
  return true;
}
