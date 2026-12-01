/**
 * Workflow File Handlers
 *
 * Route handlers for reading and writing workflow files (research, question, plan, verify).
 * handleSaveFile orchestrates the file-save pipeline stages under ./file-save/
 * (guards → content prep → status transition → critic gate → plan post-processing
 * → verify post-save automation: completion gate → adversarial review →
 * commit/PR completion) and assembles the HTTP response.
 * Not responsible for route registration, status updates, or the stage logic itself.
 */

import { prisma } from '../../../config';
import {
  NotFoundError,
  ValidationError,
  RequirementReplanHeldError,
  parseId,
} from '../../../middleware/error-handler';
import { createLogger } from '../../../config/logger';
import { VALID_FILE_TYPES, resolveWorkflowDir, getFileInfo } from '../core/workflow-helpers';
import { withTaskLifecycleLock } from '../../../services/workflow/task-lifecycle-lock';
import { reserveCritique } from '../../../services/workflow/phase-critic/critic-inflight';
import { recordVerifyRoundInBackground } from '../../../services/workflow/verify-round';
import {
  validateFileType,
  resolveTargetTask,
  guardStatusTransition,
  guardParentSubtasksTerminal,
  prepareAndPersistContent,
  computeAndApplyStatusTransition,
  runPhaseCriticGate,
  runPlanPostProcessing,
  runVerifyPostSaveAutomation,
} from './file-save';
import { buildSaveResponse } from './file-save/support/save-response';
import type { ResolvedWorkflowTask, GuardStatusTransitionOutcome } from './file-save/guards';
import type { WorkflowFileType } from '../core/workflow-helpers';

const log = createLogger('routes:workflow:handlers:files');

/**
 * Handler for GET /tasks/:taskId/files
 * Returns all workflow files and their metadata for a task.
 *
 * @param params - Route params containing taskId / ルートパラメータ
 * @param set - Elysia response set object / Elysiaレスポンス
 * @returns Workflow file list with status and path info
 * @throws {NotFoundError} When task does not exist
 * @throws {ValidationError} When taskId is invalid
 */
export async function handleGetFiles({
  params,
  set: _set,
}: {
  params: { taskId: string };
  set: { status: number };
}) {
  try {
    const taskId = parseId(params.taskId, 'task ID');

    const resolved = await resolveWorkflowDir(taskId);
    if (!resolved) {
      throw new NotFoundError('Task not found');
    }

    const { task, categoryId, themeId } = resolved;

    // Parallel retrieval of 4 file information
    const [research, question, plan, verify] = await Promise.all(
      VALID_FILE_TYPES.map((type) => getFileInfo(taskId, type)),
    );

    // Task 1687: lets the UI tell "審査中" / held apart from an ordinary in_progress.
    const { readVerifyReviewGate } =
      await import('../../../services/workflow/verify-review-pending');
    const verifyReview = await readVerifyReviewGate(taskId).catch(() => null);

    return {
      research,
      question,
      plan,
      verify,
      workflowStatus: task.workflowStatus || null,
      verifyReview,
      path: { taskId, categoryId, themeId },
    };
  } catch (err) {
    if (err instanceof ValidationError || err instanceof NotFoundError) throw err;
    log.error({ err: err }, 'Error fetching workflow files');
    throw err;
  }
}

/**
 * Handler for PUT /tasks/:taskId/files/:fileType
 * Saves a workflow file and auto-transitions workflow status.
 *
 * @param params - Route params with taskId and fileType / ルートパラメータ
 * @param body - Request body containing content and optional language / リクエストボディ
 * @param set - Elysia response set / Elysiaレスポンス
 * @returns Save result with updated workflow status and optional commit/PR info
 * @throws {ValidationError} When fileType or content is invalid
 * @throws {NotFoundError} When task does not exist
 */
export async function handleSaveFile({
  params,
  body,
  set,
  headers,
}: {
  params: { taskId: string; fileType: string };
  body: unknown;
  set: { status: number };
  headers?: Record<string, string | undefined>;
}) {
  try {
    const taskId = parseId(params.taskId, 'task ID');

    const fileType = validateFileType(params.fileType);

    const resolved = await resolveTargetTask(taskId);

    // NOTE: guardStatusTransition may fast-forward draft → research_done and
    // mutates resolved.task.workflowStatus in place — currentStatus below must
    // be read AFTER this call so it sees the fast-forwarded value.
    const guardResult = await guardStatusTransition(taskId, fileType, resolved, {
      body,
      sourceHeader: headers?.['x-rapitas-source'],
    });
    if (!guardResult.ok) {
      set.status = guardResult.httpStatus;
      return guardResult.body;
    }
    // The review reservation (task 1687) lives until this request answers.
    try {
      return await saveGuardedFile(taskId, fileType, body, set, resolved, guardResult);
    } finally {
      guardResult.releaseReview?.();
    }
  } catch (err) {
    if (err instanceof ValidationError || err instanceof NotFoundError) throw err;
    // NOTE (task #1041): RequirementReplanHeldError already routes through
    // middleware/error-handler.ts's `error instanceof AppError` branch, which
    // skips its own log.error — but this catch used to unconditionally
    // re-log the same held state as a SECOND ERROR (logger
    // routes:workflow:handlers:files) before rethrowing, duplicating the
    // error-handler ERROR for one expected state guard (stale_task etc.).
    if (err instanceof RequirementReplanHeldError) throw err;
    log.error({ err: err }, 'Error saving workflow file');
    throw err;
  }
}

/** The save pipeline after the guards passed (split out so the reservation is released in one place). */
async function saveGuardedFile(
  taskId: number,
  fileType: WorkflowFileType,
  body: unknown,
  set: { status: number },
  resolved: ResolvedWorkflowTask,
  guard: Extract<GuardStatusTransitionOutcome, { ok: true }>,
) {
  const { status: currentStatusForGuard, lateFail } = guard;
  await guardParentSubtasksTerminal(taskId, fileType, currentStatusForGuard);

  const prep = await prepareAndPersistContent({
    taskId,
    fileType,
    body,
    currentStatusForGuard,
    // Task 1663: the merge hold is recorded before the failing report is written.
    beforePersist: lateFail
      ? async () => {
          const { recordLateFailVerify } = await import('./file-save/late-fail/admission');
          await recordLateFailVerify(taskId, lateFail);
        }
      : undefined,
  });
  if (!prep.ok) {
    set.status = prep.status;
    return prep.body;
  }
  const { content, fileLanguage, savedContent } = prep;
  // Task 1583: one verifier round per verify.md save (late findings); never blocks the save.
  if (fileType === 'verify') recordVerifyRoundInBackground(taskId, savedContent);

  const currentStatus = resolved.task.workflowStatus;

  // Question saves (awaiting_question writes) are serialized on the same
  // taskId lock the scheduler's advanceActiveTask uses for its
  // resolveTaskWorkflowState read, so a scheduler tick can never observe a
  // stale workflowStatus mid-write and fall into the queue-loss re-enqueue
  // branch (task #901). research/plan/verify never write awaiting_question
  // and are excluded — verify in particular can run
  // runVerifyPostSaveAutomation for minutes, which must not block the
  // scheduler's same-task lock.
  // NOTE: plan_created is written before the critique registers; reserve so an
  // auto-approval cannot slip into that window (task 1593).
  const releaseCritique = fileType === 'plan' ? reserveCritique(taskId) : undefined;
  let transition: Awaited<ReturnType<typeof computeAndApplyStatusTransition>>;
  let critic: Awaited<ReturnType<typeof runPhaseCriticGate>>;
  try {
    transition =
      fileType === 'question'
        ? await withTaskLifecycleLock(taskId, () =>
            computeAndApplyStatusTransition({ taskId, fileType, currentStatus, savedContent }),
          )
        : await computeAndApplyStatusTransition({
            taskId,
            fileType,
            currentStatus,
            savedContent,
            lateFail: !!lateFail,
          });
    critic = await runPhaseCriticGate({
      taskId,
      fileType,
      newStatus: transition.newStatus,
      savedContent,
      workflowMode: resolved.task.workflowMode,
    });
  } finally {
    releaseCritique?.();
  }
  let newStatus = critic.newStatus;
  const criticRejection = critic.criticRejection;

  // The plan is made against the criteria, so they are settled first: the
  // researcher's criteria review can stop a person's task here (#1561).
  if (fileType === 'research' && newStatus === 'research_done') {
    const { settleCriteriaFromResearch } =
      await import('../../../services/workflow/research-criteria-review');
    if (await settleCriteriaFromResearch(taskId, savedContent)) newStatus = 'awaiting_question';
  }

  const planPost = await runPlanPostProcessing({
    taskId,
    fileType,
    newStatus,
    content,
    fileLanguage,
  });
  newStatus = planPost.newStatus;
  const { autoApproved, splitResult } = planPost;

  // Completion gate → adversarial jury → commit/PR/merge, registered as ONE
  // in-flight unit before any of it runs (task 660: registering only the
  // commit/PR stage left the gate + jury unregistered and the runner blocked
  // task 658 mid-jury, 3.5 minutes before its PR landed).
  const commitPr = await runVerifyPostSaveAutomation({
    completionReceipt: transition.completionReceipt,
    taskId,
    fileType,
    newStatus,
    savedContent,
  });
  newStatus = commitPr.newStatus;
  const { taskMarkedDone, autoCommitPRResult } = commitPr;

  // Telemetry: a verify save that left the task BLOCKED by any gate (NOT a
  // self-repair bounce — those leave it in-progress for a re-run) is recorded
  // as a blocked outcome, so the per-theme difficulty signal reflects failures
  // as well as successes.
  if (fileType === 'verify' && !taskMarkedDone) {
    const cur = await prisma.task
      .findUnique({ where: { id: taskId }, select: { status: true } })
      .catch(() => null);
    if (cur?.status === 'blocked') {
      import('../../../services/workflow/outcome-telemetry')
        .then(({ recordTaskOutcome }) => recordTaskOutcome(taskId, 'blocked'))
        .catch(() => {});
    }
  }

  return buildSaveResponse({
    taskId,
    fileType,
    currentStatus,
    newStatus,
    autoApproved,
    splitResult,
    criticRejection,
    taskMarkedDone,
    autoCommitPRResult,
    lateFailAdmitted: !!lateFail,
    reviewOutcome: commitPr.reviewOutcome,
  });
}

// NOTE: `_handlePlanAutoApprove` lived here previously. The same logic now
// lives in `services/workflow/plan-auto-approve.ts` so the orchestrator
// path (workflow-cli-executor) and this HTTP handler share a single
// source of truth — preventing drift like the recent "auto-approve does
// not fire when planner saves via writeWorkflowFile" regression.
