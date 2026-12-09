/**
 * plan-decision-park
 *
 * Moves a blocked plan to awaiting_question in ONE transaction: status, question
 * body, pause record and queue item succeed or fail together. Does not render
 * the question, retry or notify (plan-decision-question does).
 */
import { prisma } from '../../../config/database';
import { sanitizeMarkdownContent } from '../../../utils/common/mojibake-detector';
import { collectOperatorDecisions, hashDecisions, hashText } from './operator-decisions';
import type { DecisionConflict } from './plan-decision-judge';
import { PLAN_DECISION_OVERRIDE_CAUSE, PLAN_DECISION_QUESTION_CAUSE } from './plan-decision-causes';

/** What the judgement was made on, plus the counterexamples to keep. */
export interface ParkInput {
  planHash: string;
  decisionsHash: string;
  conflicts: DecisionConflict[];
}

/**
 * `not_applicable` means asking would be wrong now; `cas_missed` means the task
 * row moved under us and the caller should read it again.
 */
export type ParkResult =
  | { outcome: 'parked'; title: string }
  | { outcome: 'not_applicable'; reason: string }
  | { outcome: 'cas_missed' };

// 'todo' はランナー経由の計画。承認は 'in-progress' を条件にするので移行時にそろえる。
const PARKABLE_STATUSES = ['in-progress', 'todo'];

const skip = (reason: string): ParkResult => ({ outcome: 'not_applicable', reason });

/**
 * Park the task with its question, only while the judged plan and decisions are
 * still the current ones.
 *
 * @param taskId - Task whose plan is blocked. / 対象タスク
 * @param input - Hashes and conflicts of the judgement. / 判定の根拠
 * @param question - question.md body. / 質問本文
 * @param stopped - True once the attempt was revoked. / 取り消されたか
 * @returns What happened. / 結果
 * @throws Whatever the database throws; nothing is written then. / DB失敗（何も残らない）
 */
export async function parkForDecisionQuestion(
  taskId: number,
  input: ParkInput,
  question: string,
  stopped: () => boolean,
): Promise<ParkResult> {
  const { planHash, decisionsHash, conflicts } = input;
  const content = sanitizeMarkdownContent(question).content;
  const body = {
    content,
    sha256: hashText(content),
    sizeBytes: Buffer.byteLength(content, 'utf-8'),
  };
  return prisma.$transaction(async (tx): Promise<ParkResult> => {
    const task = await tx.task.findUnique({
      where: { id: taskId },
      select: { workflowStatus: true, status: true, updatedAt: true, title: true },
    });
    if (task?.workflowStatus !== 'plan_created') return skip('workflow_status');
    if (!PARKABLE_STATUSES.includes(task.status)) return skip('task_status');
    const plan = await tx.workflowFile.findFirst({
      where: { taskId, fileType: 'plan' },
      orderBy: { updatedAt: 'desc' },
      select: { content: true },
    });
    if (!plan?.content || hashText(plan.content) !== planHash) return skip('plan_changed');
    const decisions = await collectOperatorDecisions(taskId, tx);
    if (hashDecisions(decisions) !== decisionsHash) return skip('decisions_changed');
    // A person may have answered "keep" while the model was judging.
    const overrides = await tx.workflowTransition.findMany({
      where: { taskId, cause: PLAN_DECISION_OVERRIDE_CAUSE },
      select: { metadata: true },
    });
    if (
      overrides.some((o) => o.metadata?.includes(planHash) && o.metadata.includes(decisionsHash))
    ) {
      return skip('overridden');
    }
    if (stopped()) return skip('stopped');

    const updated = await tx.task.updateMany({
      where: {
        id: taskId,
        workflowStatus: 'plan_created',
        status: task.status,
        updatedAt: task.updatedAt,
      },
      data: { workflowStatus: 'awaiting_question', status: 'in-progress', updatedAt: new Date() },
    });
    if (updated.count !== 1) return { outcome: 'cas_missed' };

    // The key is spelled inside each `where` so tests/schema/prisma-unique-writes can check it.
    const questionFile = { taskId, fileType: 'question' };
    const previous = await tx.workflowFile.findUnique({ where: { taskId_fileType: questionFile } });
    if (previous) {
      await tx.workflowFileVersion.create({
        data: {
          taskId,
          fileType: 'question',
          content: previous.content,
          sha256: previous.sha256,
          sizeBytes: previous.sizeBytes,
        },
      });
    }
    await tx.workflowFile.upsert({
      where: { taskId_fileType: questionFile },
      create: { ...questionFile, ...body },
      update: body,
    });
    await tx.workflowTransition.create({
      data: {
        taskId,
        fromStatus: 'plan_created',
        toStatus: 'awaiting_question',
        actor: 'system',
        cause: PLAN_DECISION_QUESTION_CAUSE,
        phase: 'plan',
        metadata: JSON.stringify({
          previousStatus: 'plan_created',
          kind: 'execution_continuation',
          planHash,
          decisionsHash,
          conflicts,
        }),
      },
    });
    await tx.workflowQueueItem.updateMany({
      where: { taskId, status: 'waiting_approval' },
      data: { status: 'queued' },
    });
    return { outcome: 'parked', title: task.title };
  });
}
