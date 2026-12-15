/**
 * plan-absence
 *
 * Confirms that a task has no plan at all (task 1728), as opposed to a plan
 * that could not be read. Not responsible for reading plan content (see
 * workflow-file-utils.readWorkflowFile, which returns null for both).
 */
import { readFile } from 'fs/promises';
import { join } from 'path';
import { prisma } from '../../../config';
import { getTaskWorkflowDir } from '../workflow-paths';

/**
 * Whether the task is confirmed to have no plan: the plan row query succeeds
 * with no row, the task resolves, and the legacy plan.md does not exist.
 * Anything that cannot be confirmed is false; never throws.
 *
 * NOTE: No query here may be softened with `.catch(() => null)` — a failed read
 * would then look like absence and grant the docs exemption. For the same
 * reason the workflow API's `exists:false` is not used: it swallows DB errors.
 *
 * @param taskId - Task to check. / 対象タスクID
 * @returns True only when absence was confirmed. / 不在を確かめられた場合のみ true
 */
export async function isPlanConfirmedAbsent(taskId: number): Promise<boolean> {
  try {
    const row = await prisma.workflowFile.findUnique({
      where: { taskId_fileType: { taskId, fileType: 'plan' } },
      select: { taskId: true },
    });
    if (row) return false;
    const task = await prisma.task.findUnique({
      where: { id: taskId },
      select: { themeId: true, theme: { select: { categoryId: true } } },
    });
    if (!task) return false;
    const dir = getTaskWorkflowDir(task.theme?.categoryId ?? null, task.themeId ?? null, taskId);
    try {
      await readFile(join(dir, 'plan.md'), 'utf-8');
      return false;
    } catch (err) {
      return (err as NodeJS.ErrnoException).code === 'ENOENT';
    }
  } catch {
    return false;
  }
}
