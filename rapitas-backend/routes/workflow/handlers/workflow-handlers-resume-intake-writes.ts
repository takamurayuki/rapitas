/**
 * Workflow Handlers / Resume Intake Writes
 *
 * Persists an intake answer into the task: goals, description (with its update
 * record), question.md and the superseded plan. The transition and the re-run
 * stay in workflow-handlers-resume.ts.
 */
import { prisma, createLogger } from '../../../config';
import {
  archiveWorkflowFile,
  readWorkflowFile,
  writeWorkflowFile,
} from '../../../services/workflow/workflow-file-utils';
import {
  writeTaskCriteria,
  type CriteriaWriteDb,
} from '../../../services/task/task-criteria-write';
import { computeCriteriaRevision } from '../../../services/task/task-criteria-revision';
import { buildDescriptionRecord } from '../../../services/workflow/plan-decision/description-record';
import { parseSpecArray } from '../../../services/intake/spec-quality-checker';
import type { IntakeSelectedFields } from '../../../services/intake/intake-selection-resolver';

// NOTE: Logger name unchanged from before the split.
const log = createLogger('routes:workflow:resume');

/** The task columns the intake writes read. */
export interface IntakeTask {
  description: string | null;
  goals: string | null;
  constraints: string | null;
  acceptanceCriteria: string | null;
  status: string;
  workspaceId: number | null;
}

/**
 * Write an intake answer into the task and its workflow files.
 *
 * @param taskId - Answered task. / 対象タスク
 * @param task - Values read before the write. / 更新前の値
 * @param answer - Answer text. / 回答本文
 * @param sourceLabel - Label folded into the answer headings. / 回答元ラベル
 * @param chosen - Option labels the answer picked, per field; empty keeps the free-text path. / 選択済みの文言
 * @throws Whatever the task update throws. / タスク更新の失敗
 */
export async function persistIntakeAnswer(
  taskId: number,
  task: IntakeTask,
  answer: string,
  sourceLabel: string,
  chosen: IntakeSelectedFields = {},
): Promise<void> {
  // Seed the structured goals so the intake gate sees a non-empty spec (else it
  // re-asks the same question on the re-run).
  const merge = (current: unknown, add: string[]): string[] => {
    const list = parseSpecArray(current);
    for (const v of add) if (!list.includes(v)) list.push(v);
    return list;
  };
  // NOTE: A picked goal replaces the free text as the goal; the text stays in the
  // description only. A field with no pick keeps the old behaviour (task 1931).
  const goals = merge(task.goals, chosen.goals ?? [answer]);
  const picked = {
    ...(chosen.constraints ? { constraints: merge(task.constraints, chosen.constraints) } : {}),
    ...(chosen.acceptanceCriteria
      ? { acceptanceCriteria: merge(task.acceptanceCriteria, chosen.acceptanceCriteria) }
      : {}),
  };

  const clarified = `${task.description ?? ''}\n\n## 仕様補足（${sourceLabel}）\n${answer}`.trim();

  // This intake pause never had a live agent session (question.md was saved
  // then the process exited) — the researcher's own execution loop
  // misreported that pause as a phase failure, which left task.status
  // stuck at 'blocked' (see workflow-cli-executor.ts's awaiting_question
  // handling). Answering only resets workflowStatus; without also clearing
  // a stale 'blocked' here, the task stays permanently unschedulable even
  // after the user answers (WorkflowOrchestrator refuses to advance any
  // 'blocked' task). Only touch it when 'blocked' — never override a
  // status set for an unrelated reason.
  const statusUpdate = task.status === 'blocked' ? { status: 'todo' as const } : {};

  // NOTE: goals are part of the completion criteria, so they go through
  // writeTaskCriteria (companion design 4.5.1) — never next to other columns.
  // The appended list was built from the read above, so the write is bound to
  // that read's revision: a goals edit that lands in between is kept, and the
  // seeding is dropped (criteria_changed_since) rather than overwriting it.
  // A refusal (a jury lock left over, for one) only skips the seeding; the
  // answer itself still lands in the description below.
  const seeded = await writeTaskCriteria(prisma as unknown as CriteriaWriteDb, {
    taskId,
    next: { goals, ...picked },
    expectedCriteriaRevision: computeCriteriaRevision(task),
    actor: 'user:answer_question',
    recordActivity: false,
  });
  if (!seeded.ok) {
    log.warn({ taskId, reason: seeded.reason }, '[answer-question] Goal seeding refused');
  }

  // NOTE: Nested in the same update, so the answer and the record that dates it
  // among the other decisions cannot part (task 1584).
  const descriptionRecord = buildDescriptionRecord({
    before: task.description,
    after: clarified,
    source: 'intake_answer',
    workspaceId: task.workspaceId,
  });

  await prisma.task.update({
    where: { id: taskId },
    data: {
      description: clarified,
      ...(descriptionRecord && { workflowTransitions: { create: descriptionRecord } }),
      workflowStatus: 'draft',
      updatedAt: new Date(),
      ...statusUpdate,
    },
  });

  // Append the answer to question.md BEFORE archiving, so the archived
  // WorkflowFileVersion keeps an audit trail of what was actually answered
  // (writeWorkflowFile itself moves the pre-append content into
  // WorkflowFileVersion, then archiveWorkflowFile moves the appended version
  // there too — archiveWorkflowFile's own signature is unchanged).
  const questionContent = await readWorkflowFile(taskId, 'question');
  if (questionContent != null) {
    const answerBlock = `\n\n## 回答（${sourceLabel}）\n${answer}`;
    await writeWorkflowFile(taskId, 'question', `${questionContent}${answerBlock}`).catch(() => {});
  }

  // Archive question.md so it is no longer a pending question.
  await archiveWorkflowFile(taskId, 'question').catch(() => {});

  // The plan was derived from the spec as it stood BEFORE this answer, so it
  // now contradicts it. Archive it too and let the planner regenerate.
  //
  // Task 662 is what this costs otherwise: an operator answer widened the scope
  // to include a UI card, the implementer built exactly that, and the
  // adversarial reviewer — which reads plan.md, not the task description —
  // rejected the diff four times in a row for violating the stale plan's
  // 「非対象（やらないこと）: UIカードの新規追加」. The planner tried to rewrite it
  // and was refused (`transition_rejected`: plan is not an allowed file type at
  // plan_approved), so nothing could break the loop. Keeping the plan is not
  // even the cheap option: one planner re-run cost ~$1 on that task, the four
  // wasted implement+verify cycles cost ~$8.
  //
  // Unconditional on purpose. Detecting whether an answer 'materially' changes
  // scope is the same kind of guess that keeps being wrong; regenerating one
  // cheap phase is the reliable option.
  await archiveWorkflowFile(taskId, 'plan').catch(() => {});
}
