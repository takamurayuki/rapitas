/**
 * Resume / Criteria Changes Apply
 *
 * Writes the completion-criteria rewrite of the answered options (task 2059):
 * checked before the answer slot is claimed, written after it on the revision
 * that was checked. Only a person's answer writes (task 2065). Not responsible
 * for deciding whether an unattended answer
 * may adopt an option (question-criteria-changes.ts).
 */
import { prisma } from '../../../../config';
import { ConflictError } from '../../../../middleware/error-handler';
import {
  computeCriteriaRevision,
  criteriaListsOf,
} from '../../../../services/task/task-criteria-revision';
import {
  criteriaFreezeReason,
  writeTaskCriteria,
  type CriteriaWriteDb,
} from '../../../../services/task/task-criteria-write';
import { isVerifyReviewPending } from '../../../../services/workflow/verify-review-pending';
import {
  planCriteriaChanges,
  type CriteriaChange,
  type CriteriaChangeFailure,
} from '../../../../services/workflow/question-criteria-changes';
import { matchQuestionSelections } from '../../../../services/workflow/question-answer-routing';
import { readWorkflowFile } from '../../../../services/workflow/workflow-file-utils';
import type { TransitionActor } from '../../../../services/workflow/transition-recorder';
import type { AnswerSelection } from '../workflow-handlers-resume';

/** Outcome reported with the answer and recorded on its transition. / 書き換えの結果 */
export type CriteriaRewrite =
  | { applied: true; changes: CriteriaChange[] }
  | { applied: false; reason: CriteriaChangeFailure | 'write_refused'; missing: string[] };

/** A rewrite checked but not yet written; null when the answer asks for none. */
export type PreparedCriteriaChanges =
  | { next: string[]; changes: CriteriaChange[]; revision: string }
  | { failed: CriteriaRewrite }
  | null;

/**
 * A person's answer goes on and reports the failure; anyone else is refused
 * the whole answer, since it asked for a rewrite it may not make.
 */
function refuse(
  actor: TransitionActor,
  reason: CriteriaChangeFailure | 'write_refused',
  missing: string[] = [],
): CriteriaRewrite {
  if (actor !== 'user') {
    throw new ConflictError(
      `完了条件を書き換えられないため、この回答は適用できません（${reason}）`,
      'criteria_change_unapplicable',
    );
  }
  return { applied: false, reason, missing };
}

/**
 * Match the answer against the saved question and check the rewrite applies.
 * Reads the task only when a selected option asks for a rewrite.
 *
 * @param taskId - Task being answered. / 対象タスク
 * @param selections - The answer's selections. / 回答の選択
 * @param actor - Who answers. / 回答者
 * @returns What to write, a failure to report, or null. / 書く内容・失敗・対象外
 * @throws {ConflictError} `criteria_change_unapplicable` for a non-human answer. / 人以外は拒否
 */
export async function prepareCriteriaChanges(
  taskId: number,
  selections: AnswerSelection[] | undefined,
  actor: TransitionActor,
): Promise<PreparedCriteriaChanges> {
  if (!selections?.length) return null;
  const selected = matchQuestionSelections(
    await readWorkflowFile(taskId, 'question'),
    selections,
  ).map((s) => s.option);
  if (planCriteriaChanges(selected, []).kind === 'none') return null;
  // NOTE: Task 2065 — question.md can be re-saved after an unattended path judged it, so the
  // write side refuses every non-human rewrite too (throws here).
  if (actor !== 'user') refuse(actor, 'write_refused');

  const row = await prisma.task.findUnique({
    where: { id: taskId },
    select: {
      goals: true,
      constraints: true,
      acceptanceCriteria: true,
      status: true,
      workflowStatus: true,
      haltReason: true,
      juryRunId: true,
    },
  });
  if (!row) return { failed: refuse(actor, 'write_refused') };
  const plan = planCriteriaChanges(selected, criteriaListsOf(row).acceptanceCriteria);
  if (plan.kind === 'none') return null;
  if (plan.kind === 'fail') return { failed: refuse(actor, plan.reason, plan.missing) };
  if (criteriaFreezeReason(row) || isVerifyReviewPending(taskId)) {
    return { failed: refuse(actor, 'write_refused') };
  }
  return { next: plan.next, changes: plan.changes, revision: computeCriteriaRevision(row) };
}

/**
 * Write the prepared rewrite, bound to the revision it was checked on.
 *
 * @param taskId - Task being answered. / 対象タスク
 * @param prepared - Result of {@link prepareCriteriaChanges}. / 事前確認の結果
 * @param actor - Who answers. / 回答者
 * @returns The outcome, or undefined when nothing was asked. / 結果（対象外は undefined）
 * @throws {ConflictError} `criteria_change_unapplicable` when a non-human write is refused. / 書き込み拒否
 */
export async function commitCriteriaChanges(
  taskId: number,
  prepared: PreparedCriteriaChanges,
  actor: TransitionActor,
): Promise<CriteriaRewrite | undefined> {
  if (!prepared) return undefined;
  if ('failed' in prepared) return prepared.failed;
  const written = await writeTaskCriteria(prisma as unknown as CriteriaWriteDb, {
    taskId,
    next: { acceptanceCriteria: prepared.next },
    expectedCriteriaRevision: prepared.revision,
    actor: `${actor === 'user' ? 'user' : 'system'}:question-answer`,
    reason: 'question_criteria_changes',
  });
  return written.ok ? { applied: true, changes: prepared.changes } : refuse(actor, 'write_refused');
}
