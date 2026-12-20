import { withTaskLifecycleLock } from '../../../services/workflow/task-lifecycle-lock';
/**
 * Workflow Handlers / Resume
 *
 * `awaiting_question` 状態から、保存された previousStatus に復帰する API ハンドラ。
 * question.md がユーザーによって解消（回答記入 or 削除）された後、エージェント実行を
 * 再開させるために呼ばれる。
 */

import { prisma } from '../../../config';
import { recordTransition } from '../../../services/workflow/transition-recorder';
import type { TransitionActor } from '../../../services/workflow/transition-recorder';
import { ValidationError, NotFoundError, ConflictError } from '../../../middleware/error-handler';
import { createLogger } from '../../../config';
import type { WorkflowStatus } from '../../../services/workflow/workflow-types';
import { triggerReExecutionAfterAnswer } from './workflow-handlers-resume-redispatch';
import { reconcileDecisionsAfterAnswer } from './workflow-handlers-resume-decision-hold';
import {
  applyQuestionAnswerByKind,
  type QuestionAnswerKind,
} from './workflow-handlers-resume-dispatch';
import { isValidEntityId } from '../../../utils/common/id-validation';
import type { AnswerSelection } from './answer-selections';
import { readAnswerRequest } from './workflow-handlers-resume-answer-request';
import { persistIntakeAnswer } from './workflow-handlers-resume-intake-writes';
import {
  resolveTaskSelections,
  type IntakeSelectedFields,
} from '../../../services/intake/intake-selection-resolver';
import { releaseHaltOnHumanAnswer } from '../../../services/workflow/halt-release';

const log = createLogger('routes:workflow:resume');

interface AnswerContext {
  params: { taskId: string };
  body?: { answer?: string; selections?: unknown; resumeImplementer?: boolean } | unknown;
  set: { status?: number };
  headers?: Record<string, string | undefined>;
}

// Moved to answer-selections.ts to keep this file under the size limit; the
// type is re-exported so existing imports keep working.
export type { AnswerSelection } from './answer-selections';

/** Input to {@link applyIntakeQuestionAnswer}. */
export interface ApplyIntakeAnswerParams {
  taskId: number;
  answer: string;
  /** Who is recorded as having answered (HTTP callers always pass 'user'). / 記録するactor */
  actor: TransitionActor;
  /** Label folded into the description/question.md answer headings (e.g. 'ユーザー選択'). / 回答元ラベル */
  sourceLabel: string;
  selections?: AnswerSelection[];
  /** Labels already resolved from selections by the dispatcher; read here when absent. / 解決済みの選択 */
  chosen?: IntakeSelectedFields;
  /** Extra fields merged into the recorded transition's metadata. / 追加メタデータ */
  extraMetadata?: Record<string, unknown>;
}

/**
 * Core logic for applying an answer to a workflow QUESTION (the intake quality
 * gate's `question.md` asking for goals/constraints/acceptance, or any
 * spec-clarification question). The answer is appended to the task description
 * as a 仕様補足 section AND seeded into the structured `goals` field so the
 * intake gate sees a non-empty spec instead of re-asking; question.md is
 * archived and the workflow is reset to `draft` so research re-runs with the
 * enrichment.
 *
 * Transport-agnostic on purpose: {@link handleAnswerWorkflowQuestion} (HTTP,
 * `actor:'user'`) and the stale-question auto-answer heal pass (in-process,
 * `actor:'system'`) both call this directly so the goals/question.md/plan.md
 * handling never drifts between the two callers.
 *
 * @param params - Answer to apply. / 適用する回答
 * @returns The task id and the status it was reset to. / 反映後の状態
 * @throws {NotFoundError} タスクが見つからない場合
 */
export async function applyIntakeQuestionAnswerLocked(params: ApplyIntakeAnswerParams): Promise<{
  taskId: number;
  ok: true;
  toStatus: WorkflowStatus;
  /** True when a paused theme found no free slot: the answer is saved and the task waits queued. / 枠待ち */
  waitingForSlot?: true;
}> {
  const { taskId, answer, actor, sourceLabel, selections, extraMetadata } = params;

  const task = await prisma.task.findUnique({
    where: { id: taskId },
    select: {
      id: true,
      description: true,
      goals: true,
      constraints: true,
      acceptanceCriteria: true,
      workflowStatus: true,
      status: true,
      workspaceId: true,
    },
  });
  if (!task) {
    throw new NotFoundError('Task not found');
  }

  // NOTE: Resolved before any write — question.md is archived by the persist below.
  const chosen = params.chosen ?? (await resolveTaskSelections(taskId, selections));
  await persistIntakeAnswer(taskId, task, answer, sourceLabel, chosen);

  await recordTransition({
    taskId,
    fromStatus: (task.workflowStatus as WorkflowStatus) ?? 'draft',
    toStatus: 'draft',
    actor,
    cause: 'intake_question_answered',
    metadata: {
      ...(selections ? { selections } : {}),
      ...(extraMetadata ?? {}),
      // Task 1603: answer records tell a proxy answer from a person's by this label.
      sourceLabel,
    },
  });

  log.info(
    { taskId, actor },
    '[Workflow:Answer] Recorded answer to workflow question; reset to draft',
  );

  // Errors are logged inside triggerReExecutionAfterAnswer and never thrown —
  // a failed auto re-run must not fail this response (the answer itself is
  // already durably recorded above; the user can still re-run manually).
  const resume = await triggerReExecutionAfterAnswer(taskId);

  return {
    taskId,
    ok: true,
    toStatus: 'draft',
    ...(resume === 'waiting_slot' ? { waitingForSlot: true as const } : {}),
  };
}

/**
 * HTTP entry point for {@link applyIntakeQuestionAnswer}: validates the
 * request (taskId, `X-Rapitas-Source` header, non-blank answer) and maps
 * thrown errors to the response status, then delegates.
 *
 * Without this, an intake `question.md` was displayed in the Q&A tab but had no
 * answer path (the interactive panel only handled live mid-execution questions),
 * so the user could not actually answer the agent.
 *
 * @param ctx - Handler context with answer, optional selections and resumeImplementer. / 回答ボディ
 * @returns The task id and the status it was reset to. / 反映後の状態
 * @throws {ValidationError} taskId 不正 / answer 未指定
 * @throws {NotFoundError} タスクが見つからない場合
 */
export async function handleAnswerWorkflowQuestion({
  params,
  body,
  set,
  headers,
}: AnswerContext): Promise<{
  taskId: number;
  ok: true;
  toStatus: WorkflowStatus;
  /** Kind resolved for this answer — surfaced for observability; the UI does not parse it. / 解決されたkind */
  resolvedKind: QuestionAnswerKind;
  /** 枠待ち時の表示文言。 */
  message?: string;
  /** True when a paused theme found no free slot: the answer is saved and the task waits queued. / 枠待ち */
  waitingForSlot?: true;
  /** Task 2059: whether the completion criteria were rewritten with the answer. / 条件の書き換え結果 */
  criteriaRewrite?: Awaited<ReturnType<typeof applyQuestionAnswerByKind>>['criteriaRewrite'];
}> {
  if (!isValidEntityId(params.taskId)) {
    set.status = 400;
    throw new ValidationError('Invalid taskId');
  }
  const taskId = Number(params.taskId);

  const { answer, sourceLabel, selections, comments } = await readAnswerRequest(taskId, {
    body,
    set,
    headers,
  });

  try {
    const result = await applyQuestionAnswerByKind({
      taskId,
      answer,
      actor: 'user',
      sourceLabel,
      selections,
      comments,
      // The X-Rapitas-Source check above has already proven this answer is a
      // human decision, which is what entitles it to supersede a stop that
      // sealed the pause shut (task 944). No other caller may pass this.
      stopOverride: true,
      // Operator's explicit "keep the plan, resume the implementer" (task 1546).
      resumeImplementer: (body as { resumeImplementer?: unknown })?.resumeImplementer === true,
    });
    // NOTE: plan revision only persists research_done; nothing else starts the planner, so the
    // task would sit with no agent and no queue item (task 1310). Runs outside the task lock.
    // A person's answer is the new hypothesis a no-progress halt waits for (task 520).
    await releaseHaltOnHumanAnswer(result.taskId, answer, sourceLabel).catch(() => false);
    // Task 1537: the answer may settle the inbox's decision; put back an exclusion it owns.
    await reconcileDecisionsAfterAnswer(result.taskId, 'answer');
    const resume =
      result.kind === 'plan_revision'
        ? await triggerReExecutionAfterAnswer(result.taskId)
        : 'started';
    return {
      taskId: result.taskId,
      ok: true,
      toStatus: result.toStatus,
      resolvedKind: result.kind,
      ...(result.criteriaRewrite ? { criteriaRewrite: result.criteriaRewrite } : {}),
      ...(resume === 'waiting_slot' || result.waitingForSlot
        ? {
            waitingForSlot: true as const,
            message: '実行枠の空きを待機中です。回答は保存されています。',
          }
        : {}),
    };
  } catch (err) {
    if (err instanceof NotFoundError) set.status = 404;
    else if (err instanceof ConflictError) set.status = 409;
    else if (err instanceof ValidationError) set.status = 400;
    throw err;
  }
}

export function applyIntakeQuestionAnswer(
  params: Parameters<typeof applyIntakeQuestionAnswerLocked>[0],
) {
  return withTaskLifecycleLock(params.taskId, () => applyIntakeQuestionAnswerLocked(params));
}

// Resume (execution_continuation/completion_confirmation) applier + its HTTP
// handler now live in workflow-handlers-resume-continuation.ts (task 902,
// split to stay under the file-size ratchet). Re-exported here so existing
// importers of this module keep working unchanged.
export {
  applyResumeFromQuestionAnswerLocked,
  applyResumeFromQuestionAnswer,
  handleResumeFromQuestion,
  type ApplyResumeAnswerParams,
} from './workflow-handlers-resume-continuation';
