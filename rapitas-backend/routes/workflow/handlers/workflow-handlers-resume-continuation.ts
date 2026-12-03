/**
 * Workflow Handlers / Resume Continuation
 *
 * Resumes an `awaiting_question` task back to the status it was in before the
 * question was raised, WITHOUT resetting to `draft` or archiving plan.md —
 * the execution_continuation/completion_confirmation counterpart to
 * workflow-handlers-resume.ts's spec_change (draft-reset) path. Split out
 * (task 902) to stay under the file-size ratchet. Not responsible for
 * deciding WHICH kind applies — workflow-handlers-resume-dispatch.ts does
 * that and calls into this module.
 */
import { prisma } from '../../../config';
import { recordTransition } from '../../../services/workflow/transition-recorder';
import type { TransitionActor } from '../../../services/workflow/transition-recorder';
import { ValidationError, NotFoundError, ConflictError } from '../../../middleware/error-handler';
import { createLogger } from '../../../config';
import type { WorkflowStatus } from '../../../services/workflow/workflow-types';
import { resolveTaskWorkflowState } from '../../../services/task/task-resolver';
import {
  readWorkflowFile,
  writeWorkflowFile,
} from '../../../services/workflow/workflow-file-utils';
import { triggerRedispatchAfterResume } from './workflow-handlers-resume-redispatch';
import { reconcileDecisionsAfterAnswer } from './workflow-handlers-resume-decision-hold';
import { readQuestionMetadata } from '../../../services/workflow/question-kind-resolver';
import {
  applyQuestionAnswerByKind,
  type QuestionAnswerKind,
} from './workflow-handlers-resume-dispatch';
import { isValidEntityId } from '../../../utils/common/id-validation';
import {
  recordOperatorInput,
  restoreStatusWithAnswer,
  sendBackToPlanner,
} from './workflow-handlers-resume-operator-input';

const log = createLogger('routes:workflow:resume');

interface ResumeContext {
  params: { taskId: string };
  body?: unknown;
  set: { status?: number };
}

/** Input to {@link applyResumeFromQuestionAnswer}. */
export interface ApplyResumeAnswerParams {
  taskId: number;
  /** Who is recorded as having resolved the pause (HTTP callers always pass 'user'). / 記録するactor */
  actor: TransitionActor;
  /**
   * Answer text to append to question.md as an audit trail, WITHOUT
   * archiving (unlike the intake path — plan保持のまま resumeStatus へ復帰する
   * execution_continuation/completion_confirmation kind向け). Omitted/empty
   * leaves question.md untouched — existing callers (auto-answer heal pass's
   * `file_saved:question` branch) that never passed an answer keep their
   * current behavior unchanged. / question.mdへ追記する回答本文
   */
  answer?: string;
  /** Picked options; read only by the plan/decision question. / 選ばれた選択肢 */
  selections?: { questionId: string; selectedKey: string | null }[];
  /**
   * Audit marker only: a `completion_confirmation` resume still relies on the
   * periodic reconcilers to settle commit/PR/merge. / 監査記録のみ（副作用なし）
   */
  recheckCompletionGate?: boolean;
  /** Extra fields merged into the recorded transition's metadata. / 追加メタデータ */
  extraMetadata?: Record<string, unknown>;
}

/**
 * Core logic to resume an `awaiting_question` task back to the status it was
 * in before the question was raised.
 *
 * 復帰先 status は `WorkflowTransition` の最新 `to_status='awaiting_question'`
 * 行の `metadata.previousStatus` から取得する。metadata に値が無い古い遷移は
 * `in_progress` を fallback に使う。question.md は archive しない — 実装フェーズ発
 * の質問は plan.md が生きたままの状態で再開する必要があるため。
 *
 * Transport-agnostic on purpose: {@link handleResumeFromQuestion} (HTTP,
 * `actor:'user'`) and the stale-question auto-answer heal pass (in-process,
 * `actor:'system'`) both call this directly.
 *
 * @param params - Resume request. / 再開リクエスト
 * @returns 新しい workflowStatus と復帰先の根拠 / 復帰した状態オブジェクト
 * @throws {ValidationError} status が awaiting_question でない場合
 * @throws {NotFoundError} タスクが見つからない場合
 */
export async function applyResumeFromQuestionAnswerLocked(
  params: ApplyResumeAnswerParams,
): Promise<{
  taskId: number;
  fromStatus: WorkflowStatus;
  toStatus: WorkflowStatus;
  source: 'transition_metadata' | 'fallback';
}> {
  const { taskId, actor, answer, selections, recheckCompletionGate, extraMetadata } = params;

  const task = await resolveTaskWorkflowState(taskId);
  if (!task) {
    throw new NotFoundError('Task not found');
  }

  if (task.workflowStatus !== 'awaiting_question') {
    throw new ValidationError(
      `Cannot resume: task ${taskId} is in status "${task.workflowStatus}", expected "awaiting_question"`,
    );
  }

  // 直近の awaiting_question 遷移ログから previousStatus を読み出す
  const lastWaitingTransition = await prisma.workflowTransition.findFirst({
    where: { taskId, toStatus: 'awaiting_question' },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: { cause: true, metadata: true, fromStatus: true, createdAt: true },
  });

  let resumeStatus: WorkflowStatus = 'in_progress';
  let source: 'transition_metadata' | 'fallback' = 'fallback';
  if (lastWaitingTransition) {
    const meta = readQuestionMetadata(lastWaitingTransition.metadata);
    const prev = meta?.previousStatus;
    if (typeof prev === 'string' && prev !== 'awaiting_question') {
      resumeStatus = prev as WorkflowStatus;
      source = 'transition_metadata';
    } else if (
      lastWaitingTransition.fromStatus &&
      lastWaitingTransition.fromStatus !== 'awaiting_question'
    ) {
      // metadata 欠落でも fromStatus が残っていれば優先する
      resumeStatus = lastWaitingTransition.fromStatus as WorkflowStatus;
      source = 'transition_metadata';
    }
  }

  log.info(
    `[Workflow:Resume] Task ${taskId}: awaiting_question → ${resumeStatus} (source=${source}, actor=${actor})`,
  );

  let questionExcerpt = '';
  // 回答は question.md に追記し、承認済みの計画を維持して復帰する。
  // 公開 PUT は質問待ちへの遷移を再発火させるため、内部の保存関数を使う。
  if (answer) {
    const questionContent = await readWorkflowFile(taskId, 'question');
    if (questionContent != null) {
      questionExcerpt = questionContent.slice(0, 500);
      const answerBlock = `\n\n## 回答\n${answer}`;
      await writeWorkflowFile(taskId, 'question', `${questionContent}${answerBlock}`).catch(
        () => {},
      );
    }
  }

  // NOTE: A `keep` override is written BEFORE the status moves, so an approval
  // attempt that sees the resumed status also sees it (task 1584).
  const input = await recordOperatorInput({
    taskId,
    actor,
    answer,
    selections,
    questionExcerpt,
    pause: lastWaitingTransition,
  });

  // Task 1664 (lazy import): operator-only answer on a verified, unchanged PR → verify_done.
  const route = selections?.length ? await import('./resume/operator-only-verified-route') : null;
  const verified = await route?.judgeOperatorOnlyAnswer({
    taskId,
    previousStatus: resumeStatus,
    selections: selections ?? [],
    pause: lastWaitingTransition,
  });
  if (verified) resumeStatus = 'verify_done';

  const resolved = {
    taskId,
    fromStatus: 'awaiting_question',
    toStatus: resumeStatus,
    actor,
    cause: 'question_resolved',
    metadata: {
      source,
      ...(recheckCompletionGate ? { recheckCompletionGate: true } : {}),
      ...input.metadata,
      ...verified?.metadata,
      ...(extraMetadata ?? {}),
    },
  };

  // NOTE: A person's answer constrains later plans, so it commits together with
  // the status. recordTransition swallows write failures and cannot carry it.
  const carriesDecision = input.metadata.operatorAnswer !== undefined;
  if (carriesDecision) {
    await restoreStatusWithAnswer(resolved);
  } else {
    await prisma.task.update({
      where: { id: taskId },
      data: { workflowStatus: resumeStatus, updatedAt: new Date() },
    });
  }

  // Status-desync backstop (task #804; mirrors the executor epilogue's #706
  // fix): this handler advances workflowStatus but left task.status alone,
  // so a task whose status had reverted to 'todo' (stale-heartbeat lease
  // sweep) stayed desynced until the next dispatch. Conditional so a
  // concurrent 'blocked' set by another actor is never clobbered.
  await prisma.task.updateMany({
    where: { id: taskId, status: 'todo' },
    data: { status: 'in-progress' },
  });

  // Recorded after the status moved, so a failed update leaves no resolved row.
  if (!carriesDecision) await recordTransition(resolved);

  // Free text on the decision question is a revision instruction, never approval.
  let toStatus = resumeStatus;
  if (input.reviseInstruction) {
    await sendBackToPlanner(taskId, input.reviseInstruction, extraMetadata?.sourceLabel);
    toStatus = 'research_done';
  }

  // A held task belongs to the merge watcher and is not redispatched. Redispatch errors
  // are logged inside and never thrown: the resume above is already durable.
  if (!(await verified?.hold())) await triggerRedispatchAfterResume(taskId);

  return {
    taskId,
    fromStatus: 'awaiting_question',
    toStatus,
    source,
  };
}

/**
 * HTTP entry point for {@link applyResumeFromQuestionAnswer}: validates
 * taskId and maps thrown errors to the response status, then delegates.
 *
 * @param ctx - Elysia ハンドラコンテキスト
 * @returns 解決されたkindと復帰先status / 適用結果
 * @throws {ValidationError} taskId が不正、または `spec_change` kind に回答本文なしで呼ばれた場合
 * @throws {NotFoundError} タスクが見つからない場合、または保留中の質問がない場合
 * @throws {ConflictError} 停止中・古い質問・同時回答のいずれか
 */
export async function handleResumeFromQuestion({ params, set }: ResumeContext): Promise<{
  taskId: number;
  ok: true;
  toStatus: WorkflowStatus;
  resolvedKind: QuestionAnswerKind;
}> {
  if (!isValidEntityId(params.taskId)) {
    set.status = 400;
    throw new ValidationError('Invalid taskId');
  }
  const taskId = Number(params.taskId);

  try {
    const result = await applyResumeFromQuestionAnswer({ taskId, actor: 'user' });
    // Task 1537: the person's resume may settle the inbox's decision.
    await reconcileDecisionsAfterAnswer(result.taskId, 'resume');
    return {
      taskId: result.taskId,
      ok: true,
      toStatus: result.toStatus,
      resolvedKind: result.kind,
    };
  } catch (err) {
    if (err instanceof NotFoundError) set.status = 404;
    else if (err instanceof ValidationError) set.status = 400;
    else if (err instanceof ConflictError) set.status = 409;
    throw err;
  }
}

/**
 * Legacy public entry point for the `resume-from-question` endpoint /
 * auto-answer heal pass. Resolves the recorded (or derived) `kind` for the
 * task's pending question and delegates to {@link applyQuestionAnswerByKind}
 * — the same kind-based routing and competing-answer guards `answer-question`
 * uses, so a caller cannot bypass either by choosing this endpoint over the
 * other (task 902). `spec_change` questions are rejected (no answer body):
 * this endpoint's historical no-body shape must never silently treat an
 * unconfirmed spec change as answered.
 *
 * Deliberately UNLOCKED here — {@link applyQuestionAnswerByKind} already
 * wraps itself with `withTaskLifecycleLock`; wrapping again for the same
 * taskId would deadlock (the outer lock's own release only fires after the
 * inner call returns, which it never does while waiting on the outer lock).
 *
 * @param params - taskId/actor (+ optional extraMetadata) to answer with. / 復帰リクエスト
 * @returns The task id, resulting status, and resolved kind. / 適用結果
 */
export function applyResumeFromQuestionAnswer(params: {
  taskId: number;
  actor: TransitionActor;
  extraMetadata?: Record<string, unknown>;
}): ReturnType<typeof applyQuestionAnswerByKind> {
  return applyQuestionAnswerByKind({
    taskId: params.taskId,
    actor: params.actor,
    extraMetadata: params.extraMetadata,
  });
}
