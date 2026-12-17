/**
 * Workflow Handlers / Resume Dispatch
 *
 * Single kind-based entry point for resolving an `awaiting_question` pause:
 * reads the pause's recorded (or derived) kind and routes to the reset-draft
 * path (spec_change) or the plan-preserving resume path (execution_continuation
 * / completion_confirmation), so the caller (HTTP `answer-question` handler,
 * the stale-question auto-answer heal pass) never has to pick between the two
 * underlying appliers itself. Split out of workflow-handlers-resume.ts (task
 * 902) to stay under the file-size ratchet. Not responsible for validating
 * the HTTP request — callers do that before invoking this.
 */
import { prisma } from '../../../config';
import { NotFoundError, ValidationError } from '../../../middleware/error-handler';
import { withTaskLifecycleLock } from '../../../services/workflow/task-lifecycle-lock';
import {
  assertTaskNotStopping,
  assertQuestionNotOutdated,
  assertQuestionVersion,
  claimQuestionAnswerSlot,
} from './workflow-handlers-resume-guards';
import {
  resolveExplicitOrDefaultKind,
  resolveQuestionAnswerStrategy,
  readQuestionMetadata,
  type QuestionKind,
} from '../../../services/workflow/question-kind-resolver';
import type { WorkflowStatus } from '../../../services/workflow/workflow-types';
import { applyIntakeQuestionAnswerLocked } from './workflow-handlers-resume';
import { applyResumeFromQuestionAnswerLocked } from './workflow-handlers-resume-continuation';
import { readWorkflowFile } from '../../../services/workflow/workflow-file-utils';
import { resolveTaskSelections } from '../../../services/intake/intake-selection-resolver';
import {
  appendAutoAnswerNote,
  assertAutoAnswerStillCurrent,
} from './workflow-handlers-resume-auto-answer-guard';
import {
  decideAnswerRouting,
  matchQuestionSelections,
} from '../../../services/workflow/question-answer-routing';
import { FILE_SPLIT_CAUSES } from '../../../services/workflow/task-fit/file-split/file-split-causes';
import { PLAN_DECISION_QUESTION_CAUSE } from '../../../services/workflow/plan-decision/plan-decision-causes';
import {
  isMockQuestionCause,
  loadMockAnswerModule,
} from '../../../services/workflow/screen-mock/screen-mock-question';
import type { ApplyQuestionAnswerByKindParams, QuestionAnswerKind } from './resume/answer-params';
// NOTE: The revision routing moved out for file size (#1632).
import { answerDedicatedPause } from './resume/dedicated-pause-route';
import { tryRoutePlanRevision } from './resume/plan-revision-route';
import { resumeResultPipeline } from './resume/result-pipeline-resume';
import { approveKeptPlan, isPlanDecisionKeep } from './resume/keep-plan-approval';

// NOTE: The guards moved out for file size (task 1584); callers still import them from here.
export { assertTaskNotStopping, assertQuestionNotOutdated, claimQuestionAnswerSlot };

// NOTE: The input types moved out for file size; callers still import them from here.
export type { ApplyQuestionAnswerByKindParams, QuestionAnswerKind };

const VALID_KINDS = new Set<QuestionKind>([
  'spec_change',
  'execution_continuation',
  'completion_confirmation',
]);

/**
 * Resolve the currently-pending question's kind and answer it via the
 * strategy that kind maps to.
 *
 * Guards, in order (each rejects with NO state change on failure):
 *  1. {@link assertTaskNotStopping} — 409 `task_stopping`, unless a human
 *     answer claims the task-944 escape hatch (see {@link isStopOverrideAllowed}).
 *  2. No `awaiting_question` transition exists for the task — 404.
 *  3. `kind==='spec_change'` with no `answer` — 400 `ValidationError` (a
 *     resume-from-question caller must never silently treat an unconfirmed
 *     spec change as answered).
 *  4. 選択肢を読んだ後に {@link assertQuestionNotOutdated} — 409 `question_outdated`。
 *  5. {@link assertTaskNotStopping} again (a stop may land while the above
 *     reads were in flight) — 409 `task_stopping`.
 *  6. {@link claimQuestionAnswerSlot} — 409 `question_already_answered`.
 *
 * 改訂を要する回答は `kind:'plan_revision'` を返し、それ以外は質問種別に従う。
 *
 * @param params - Answer to apply. / 適用する回答
 * @returns The task id, resulting status, and the kind that was resolved. / 適用結果
 * @throws {NotFoundError} No pending question is on record for the task.
 * @throws {ValidationError} `spec_change` kind answered with no `answer` text.
 * @throws {ConflictError} One of the competing-answer conditions above.
 */
export async function applyQuestionAnswerByKind(params: ApplyQuestionAnswerByKindParams): Promise<{
  taskId: number;
  ok: true;
  toStatus: WorkflowStatus;
  kind: QuestionAnswerKind;
  /** Set when a paused theme had no free slot for the resume (task 1535). / 枠待ち */
  waitingForSlot?: true;
}> {
  const { keptPlan, afterLock, ...result } = await withTaskLifecycleLock(params.taskId, () =>
    applyQuestionAnswerByKindLocked(params),
  );
  // NOTE: task 1953 — 「続ける」 re-enters the repair, which takes the same non-reentrant lock.
  if (afterLock) return { ...result, toStatus: await afterLock() };
  // NOTE: Outside the lock on purpose — the judgement may re-raise the question,
  // which takes the same non-reentrant lock (task 1720).
  if (!keptPlan) return result;
  return { ...result, toStatus: await approveKeptPlan(result.taskId, result.toStatus) };
}

async function applyQuestionAnswerByKindLocked(params: ApplyQuestionAnswerByKindParams): Promise<{
  taskId: number;
  ok: true;
  toStatus: WorkflowStatus;
  kind: QuestionAnswerKind;
  /** Set when a paused theme had no free slot for the resume (task 1535). / 枠待ち */
  waitingForSlot?: true;
  /** A person kept the plan; the caller judges approval after the lock. / 承認判定の要求 */
  keptPlan?: true;
  /** Step to run after the lock is released (task 1953). / ロック外で行う処理 */
  afterLock?: () => Promise<WorkflowStatus>;
}> {
  const { taskId, answer, actor, sourceLabel, selections, extraMetadata, comments } = params;

  let stopOverridden = await assertTaskNotStopping(taskId, params);

  const target = await prisma.workflowTransition.findFirst({
    where: { taskId, toStatus: 'awaiting_question' },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: { id: true, cause: true, fromStatus: true, metadata: true },
  });
  if (!target) {
    throw new NotFoundError('No pending question found for this task');
  }

  const meta = readQuestionMetadata(target.metadata);
  const recordedKind = meta?.kind;
  const kind =
    typeof recordedKind === 'string' && VALID_KINDS.has(recordedKind as QuestionKind)
      ? (recordedKind as QuestionKind)
      : resolveExplicitOrDefaultKind({
          cause: target.cause,
          currentStatus:
            typeof meta?.previousStatus === 'string' ? meta.previousStatus : target.fromStatus,
        });

  // A resume-from-question caller (no answer body) must never silently treat
  // an unconfirmed spec change as answered — reject explicitly instead of
  // falling through to a draft reset with an empty/undefined answer.
  if (kind === 'spec_change' && !answer) {
    throw new ValidationError(
      'この質問は仕様変更(spec_change)です。回答本文なしでは処理できません。' +
        '回答本文付きの answer-question API を使用してください。',
    );
  }

  const dedicated =
    kind === 'spec_change' ||
    target.cause === 'criteria_review_question' ||
    target.cause === FILE_SPLIT_CAUSES.question ||
    isMockQuestionCause(target.cause);
  const selected =
    !dedicated && selections?.length
      ? matchQuestionSelections(await readWorkflowFile(taskId, 'question'), selections)
      : [];
  await assertQuestionNotOutdated(taskId, target.id);
  if (params.expectedQuestion)
    await assertQuestionVersion(taskId, target.id, params.expectedQuestion);
  if (params.autoAnswer) await assertAutoAnswerStillCurrent(taskId, params.autoAnswer, target.id);
  if (
    params.timeoutDedicatedAnswer &&
    (actor !== 'system' ||
      (target.cause !== FILE_SPLIT_CAUSES.question &&
        target.cause !== PLAN_DECISION_QUESTION_CAUSE))
  ) {
    throw new ValidationError('専用質問の停止記録がありません。');
  }
  // Must take the same override as guard 1. `isLatestExecutionCancelled`
  // cannot tell "the stop guard 1 already saw" from "a stop that landed since"
  // — it answers one boolean about the latest execution. Leaving this one
  // absolute would therefore re-seal the very dead end the override exists to
  // open, for every sealed pause, not just for the mid-answer race.
  stopOverridden = (await assertTaskNotStopping(taskId, params)) || stopOverridden;
  if (target.cause === PLAN_DECISION_QUESTION_CAUSE && actor === 'system') {
    const { answerPlanDecisionOnTimeout } = await import('./resume/plan-decision-timeout-route');
    const timedOut = await answerPlanDecisionOnTimeout(params, target);
    // NOTE: Only `keep` lands on plan_created; judged like a person's keep (task 1720).
    return timedOut.toStatus === 'plan_created' ? { ...timedOut, keptPlan: true } : timedOut;
  }
  // The size question (#1632) and the many-rounds question (task 1953) have their own answers.
  const dedicatedAnswer = await answerDedicatedPause(params, meta, kind, stopOverridden, target);
  if (dedicatedAnswer) return dedicatedAnswer;
  const chosen = await resolveTaskSelections(taskId, kind === 'spec_change' ? selections : []);
  // NOTE: #1913 — checked before the slot is claimed, so a refused answer changes nothing.
  const mockModule = await loadMockAnswerModule(target.cause);
  const mockAnswer = { taskId, actor, answer, selections, meta, comments, pauseId: target.id };
  mockModule?.assertScreenMockAnswer(mockAnswer);
  // NOTE: Comments belong to a mock question only; elsewhere they would be dropped unseen.
  if (!mockModule && Array.isArray(comments) && comments.length > 0) {
    throw new ValidationError('この質問にはコメントを付けられません。');
  }
  await claimQuestionAnswerSlot(
    taskId,
    params.autoAnswer?.taskUpdatedAt,
    params.requireThemeRunning,
  );
  if (params.autoAnswer) await appendAutoAnswerNote(taskId, params.autoAnswer);
  const withRun = { ...mockAnswer, resumePipeline: resumeResultPipeline };
  const mockNext = mockModule ? await mockModule.applyScreenMockAnswer(withRun) : 'resume';
  if (mockNext !== 'resume') {
    const toStatus = mockNext === 'asked' ? 'awaiting_question' : 'verify_done';
    return { taskId, ok: true, toStatus, kind };
  }

  // NOTE: The criteria question's 「推奨の完了条件に書き換える」 writes the
  // rewrite here, before the resume: the planner that runs next must read the
  // new criteria, not the ones the review flagged (asked 2026-11-20).
  if (target.cause === 'criteria_review_question') {
    const { applyCriteriaReviewSelection } =
      await import('../../../services/workflow/research-criteria-review');
    await applyCriteriaReviewSelection(taskId, meta, selections, extraMetadata);
    // #1632: the file check this question held back runs now, before any resume.
    const { applyPendingResearchFileFit } =
      await import('../../../services/workflow/task-fit/file-split/research-file-fit-answer');
    const switched = await applyPendingResearchFileFit({
      taskId,
      meta,
      resolvedMetadata: {
        ...(extraMetadata ?? {}),
        kind,
        ...(answer ? { answer } : {}),
        ...(selections?.length ? { selections } : {}),
        ...(stopOverridden ? { stopOverridden: true } : {}),
      },
    });
    // #1913: a screen change still owes the person its mocks, before the plan.
    const { raiseScreenMockAfterAnswer } =
      await import('../../../services/workflow/screen-mock/screen-mock-settle');
    if (switched || (await raiseScreenMockAfterAnswer(taskId))) {
      return { taskId, ok: true, toStatus: 'awaiting_question', kind };
    }
  }
  const decision = decideAnswerRouting(selected, {
    human: actor === 'user',
    resumeImplementer: params.resumeImplementer,
  });
  if (decision.route === 'revision') {
    return tryRoutePlanRevision(taskId, decision.trigger, decision.reason, answer, sourceLabel);
  }

  // Audit trail: the stop escape hatch, and how the answer was routed and why (task 1546).
  const overrideMetadata = {
    ...(stopOverridden ? { stopOverridden: true } : {}),
    routing: 'resume',
    routingReason: decision.reason,
  };

  const strategy = resolveQuestionAnswerStrategy(kind);
  if (strategy === 'reset_draft') {
    // Guaranteed non-empty here — the spec_change/no-answer combination was
    // already rejected above, and reset_draft only ever maps from spec_change.
    const result = await applyIntakeQuestionAnswerLocked({
      taskId,
      answer: answer as string,
      actor,
      sourceLabel: sourceLabel ?? 'answer-question',
      selections,
      chosen,
      // Intake answers reset to draft; the plan-routing audit does not apply.
      extraMetadata: {
        ...(extraMetadata ?? {}),
        kind,
        ...(stopOverridden ? { stopOverridden: true } : {}),
      },
    });
    return { ...result, kind };
  }

  const result = await applyResumeFromQuestionAnswerLocked({
    taskId,
    actor,
    answer,
    selections,
    recheckCompletionGate: strategy === 'resume_previous_no_gate',
    extraMetadata: {
      ...(extraMetadata ?? {}),
      // Task 1603: the choice is kept so answer records need not guess it from the body.
      ...(selections?.length ? { selections } : {}),
      kind,
      ...(sourceLabel ? { sourceLabel } : {}),
      ...overrideMetadata,
    },
  });
  return {
    taskId: result.taskId,
    ok: true,
    toStatus: result.toStatus,
    kind,
    ...(isPlanDecisionKeep(target.cause, actor, selections) ? { keptPlan: true as const } : {}),
  };
}
