/**
 * copilot-task-field-actions
 *
 * The copilot actions that write a single task field (status, estimate). Not responsible for
 * dispatching actions (copilot-action-service).
 */

import { prisma } from '../../config/database';
import { createLogger } from '../../config/logger';
import { writeBlockedTaskWithReason } from '../workflow/blocked-task-write';
import { MANUAL_BLOCK_COPILOT_CAUSE } from '../workflow/blocked-write-causes';
import type { CopilotActionResult } from './copilot-action.types';

const log = createLogger('copilot-action');

/** Write the status; a hold goes through the reasoned write so it is never reason-less. */
async function writeStatus(taskId: number, status: string) {
  if (status !== 'blocked') {
    return prisma.task.update({
      where: { id: taskId },
      data: { status },
      select: { id: true, title: true, status: true },
    });
  }
  const { task } = await writeBlockedTaskWithReason(prisma, {
    taskId,
    cause: MANUAL_BLOCK_COPILOT_CAUSE,
    reason: 'copilot の指示で状態がブロックに指定されました。',
    actor: 'user',
    phase: 'manual',
    source: 'copilot-action-service',
  });
  return { id: task.id, title: task.title, status: task.status };
}

/**
 * Update task status.
 *
 * @param taskId - Task to update / 対象タスク
 * @param params - `status` holds the new status / 新しい状態
 * @returns Action result; a failed write is reported, not thrown / 結果
 */
export async function handleUpdateStatus(
  taskId: number,
  params?: Record<string, unknown>,
): Promise<CopilotActionResult> {
  const status = params?.status as string | undefined;
  if (!status) {
    return {
      success: false,
      action: 'update_status',
      data: null,
      message: 'ステータスを指定してください',
    };
  }

  try {
    const updated = await writeStatus(taskId, status);

    const statusLabels: Record<string, string> = {
      todo: 'Todo',
      in_progress: '進行中',
      done: '完了',
      completed: '完了',
      blocked: 'ブロック中',
    };

    return {
      success: true,
      action: 'update_status',
      data: updated,
      message: `ステータスを「${statusLabels[status] ?? status}」に変更しました`,
    };
  } catch (err) {
    log.error({ err, taskId }, 'Status update failed');
    return {
      success: false,
      action: 'update_status',
      data: null,
      message: `ステータス更新に失敗しました: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

/**
 * Apply an estimated-hours value to the task (e.g. from an analysis result).
 *
 * @param taskId - Task to update / 対象タスク
 * @param params - `estimatedHours` holds the value / 見積もり時間
 * @returns Action result; a failed write is reported, not thrown / 結果
 */
export async function handleUpdateEstimate(
  taskId: number,
  params?: Record<string, unknown>,
): Promise<CopilotActionResult> {
  const raw = params?.estimatedHours;
  const estimatedHours = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(estimatedHours) || estimatedHours < 0) {
    return {
      success: false,
      action: 'update_estimate',
      data: null,
      message: '有効な見積もり時間を指定してください',
    };
  }

  try {
    const updated = await prisma.task.update({
      where: { id: taskId },
      data: { estimatedHours },
      select: { id: true, title: true, estimatedHours: true },
    });
    return {
      success: true,
      action: 'update_estimate',
      data: updated,
      message: `見積もりを ${estimatedHours} 時間に設定しました`,
    };
  } catch (err) {
    log.error({ err, taskId }, 'Estimate update failed');
    return {
      success: false,
      action: 'update_estimate',
      data: null,
      message: `見積もり更新に失敗しました: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}
