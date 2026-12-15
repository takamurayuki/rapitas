/**
 * Workflow File Handlers
 *
 * Route handlers for reading and writing workflow files (research, question, plan, verify, report).
 * handleSaveFile runs the guards, then the save pipeline
 * (./file-save/save-pipeline.ts: content prep → status transition → critic gate
 * → plan post-processing → verify post-save automation → response).
 * Not responsible for route registration, status updates, or the stage logic itself.
 */

import {
  NotFoundError,
  ValidationError,
  RequirementReplanHeldError,
  parseId,
} from '../../../middleware/error-handler';
import { createLogger } from '../../../config/logger';
import { VALID_FILE_TYPES, resolveWorkflowDir, getFileInfo } from '../core/workflow-helpers';
import { validateFileType, resolveTargetTask, guardStatusTransition } from './file-save';
import { saveGuardedFile } from './file-save/save-pipeline';
import { registerVerifyFileSaver } from '../../../services/workflow/verify-save-port';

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

    // Parallel retrieval of every file type, in WORKFLOW_FILE_TYPES order
    const [research, question, plan, verify, report] = await Promise.all(
      VALID_FILE_TYPES.map((type) => getFileInfo(taskId, type)),
    );

    // Task 1687: lets the UI tell "審査中" / held apart from an ordinary in_progress.
    const { readVerifyReviewGate } =
      await import('../../../services/workflow/verify-review-pending');
    const { toVerifyReviewDisplay } =
      await import('../../../services/workflow/verify-review-stage');
    const { readPostVerify } = await import('../../../services/workflow/verify-review-stage');
    const gate = await readVerifyReviewGate(taskId).catch(() => null);
    const verifyReview = toVerifyReviewDisplay(taskId, gate);
    // Task 1875: the coarse post-verify state (PR 準備中 / CI 待ち / 完了 ...).
    const postVerify = await readPostVerify(taskId, gate);

    // Task 1861: which stage stopped, once nothing is running any more.
    const { readVerifyStop } = await import('../../../services/workflow/verify-stage/stage-query');
    const verifyStop = verifyReview ? null : await readVerifyStop(taskId);

    return {
      research,
      question,
      plan,
      verify,
      report,
      workflowStatus: task.workflowStatus || null,
      verifyReview,
      verifyStop,
      postVerify,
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
 * @param assertOwnership - In-process callers only; throws once the run was stopped / 停止の確認
 * @returns Save result with updated workflow status and optional commit/PR info
 * @throws {ValidationError} When fileType or content is invalid
 * @throws {NotFoundError} When task does not exist
 */
export async function handleSaveFile({
  params,
  body,
  set,
  headers,
  assertOwnership,
}: {
  params: { taskId: string; fileType: string };
  body: unknown;
  set: { status: number };
  headers?: Record<string, string | undefined>;
  assertOwnership?: () => void;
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
      return await saveGuardedFile(
        taskId,
        fileType,
        body,
        set,
        resolved,
        guardResult,
        assertOwnership,
      );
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

// NOTE: The API executor saves verify.md through this same handler (task 1689).
registerVerifyFileSaver(handleSaveFile);

// NOTE: `_handlePlanAutoApprove` lived here previously. The same logic now
// lives in `services/workflow/plan-auto-approve.ts` so the orchestrator
// path (workflow-cli-executor) and this HTTP handler share a single
// source of truth — preventing drift like the recent "auto-approve does
// not fire when planner saves via writeWorkflowFile" regression.
