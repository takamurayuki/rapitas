/**
 * Workflow Plan Approval Requirements Handler
 *
 * Tells the approval screen which files of a plan need the human override.
 * Read-only; the approval check itself stays in workflow-handlers-plan.
 */
import { NotFoundError, parseId } from '../../../middleware/error-handler';
import { resolveTaskWorkflowState } from '../../../services/task/task-resolver';
import { readWorkflowFile } from '../../../services/workflow/workflow-file-utils';
import { selectTaskSchemaPaths } from '../../../services/workflow/report-deliverable/report-schema-paths';

/**
 * Handler for GET /tasks/:taskId/plan-approval-requirements
 *
 * NOTE: Reads the plan exactly as handleApprovePlan does, so the screen asks
 * for a reason if and only if the approval would be refused without one.
 *
 * @param params - Route params with taskId / ルートパラメータ
 * @returns Schema paths that need the override / 承認の理由が要るスキーマのパス
 * @throws {ValidationError} When the task id is invalid / タスクIDが不正な場合
 * @throws {NotFoundError} When the task does not exist / タスクが無い場合
 */
export async function handleGetPlanApprovalRequirements({
  params,
}: {
  params: { taskId: string };
}) {
  const taskId = parseId(params.taskId, 'task ID');
  const task = await resolveTaskWorkflowState(taskId);
  if (!task) {
    throw new NotFoundError('Task not found');
  }
  const planContent = await readWorkflowFile(taskId, 'plan').catch(() => null);
  return { success: true, schemaPaths: await selectTaskSchemaPaths(taskId, planContent ?? '') };
}
