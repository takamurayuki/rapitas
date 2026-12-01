/**
 * Parent / subtask terminal-state guard
 *
 * Refuses a parent task's verify.md while any of its subtasks is still open.
 * Not responsible for the status-transition guard (../guards.ts).
 */

import { prisma } from '../../../../../config';
import { ValidationError } from '../../../../../middleware/error-handler';
import { createLogger } from '../../../../../config/logger';
import type { WorkflowFileType } from '../../../core/workflow-helpers';
import { recordTransition } from '../../../../../services/workflow/transition-recorder';
import type { WorkflowStatus } from '../../../../../services/workflow/workflow-types';

const log = createLogger('routes:workflow:handlers:files');

/**
 * Rejects a verify.md save while the parent still has non-terminal subtasks.
 *
 * A split parent must never be verified/completed while any of its subtasks
 * is still non-terminal. The parent's integration verify.md and terminal
 * status are driven exclusively by subtask-completion-handler once EVERY
 * subtask reaches a terminal state. Accepting a verify.md here (an agent
 * curling it directly, or a "run" button that advanced the parent to
 * in_progress) is exactly what marked task #71 completed with 3 subtasks
 * still 'todo'. Reject before writing anything so no premature verify.md
 * lands on disk.
 *
 * @param taskId - Parent task being saved to / 対象タスク
 * @param fileType - File type being saved (no-op unless 'verify') / 保存対象ファイル種別
 * @param currentStatusForGuard - Status the transition guard evaluated / ガード適用時のステータス
 * @throws {ValidationError} When open subtasks exist for a verify save
 */
export async function guardParentSubtasksTerminal(
  taskId: number,
  fileType: WorkflowFileType,
  currentStatusForGuard: WorkflowStatus,
): Promise<void> {
  if (fileType === 'verify') {
    const TERMINAL = new Set(['done', 'failed', 'cancelled', 'archived']);
    const subtasks = await prisma.task.findMany({
      where: { parentId: taskId },
      select: { id: true, status: true },
    });
    const openSubtasks = subtasks.filter((s) => !TERMINAL.has(s.status));
    if (openSubtasks.length > 0) {
      log.warn(
        { taskId, total: subtasks.length, openIds: openSubtasks.map((s) => s.id) },
        '[Workflow] Rejected verify.md save: parent has non-terminal subtasks',
      );
      await recordTransition({
        taskId,
        fromStatus: currentStatusForGuard,
        toStatus: currentStatusForGuard,
        actor: 'system',
        cause: 'verify_blocked_incomplete_subtasks',
        phase: 'verify',
        metadata: {
          totalSubtasks: subtasks.length,
          openSubtaskIds: openSubtasks.map((s) => s.id),
        },
        invariantViolation: true,
        invariantMessage: `verify.md rejected: ${openSubtasks.length}/${subtasks.length} subtasks not terminal`,
      });
      throw new ValidationError(
        `この親タスクには未完了のサブタスクが ${openSubtasks.length} 件あります（#${openSubtasks
          .map((s) => s.id)
          .join(', #')}）。分割タスクの完了は全サブタスクの完了後に自動で行われます。` +
          `verify.md を親タスクに直接保存して完了させることはできません。`,
      );
    }
  }
}
