/**
 * task-goal-link
 *
 * Keeps a task's goal (projectId) and milestone in agreement for a create or
 * update request. Not responsible for writing the task.
 */
import type { PrismaClient } from '../../generated/prisma-postgres';
import { ValidationError } from '../../middleware/error-handler';

/** Columns to lay over the request input. */
export interface TaskGoalLink {
  projectId?: number;
  milestoneId?: null;
}

/**
 * Decide what the goal and milestone of a request must become.
 *
 * @param db - Client to read milestones and tasks from / 参照用クライアント
 * @param input - Requested goal and milestone / 指定されたゴールとマイルストーン
 * @param taskId - Task being updated; omit on create / 更新対象のタスクID（作成時は省略）
 * @returns Columns to add to the input / 入力に重ねる列
 * @throws {ValidationError} When the milestone does not exist or belongs to another goal / マイルストーンが存在しない、または別のゴールのものである場合
 */
export async function resolveTaskGoalLink(
  db: Pick<PrismaClient, 'milestone' | 'task'>,
  input: { projectId?: number; milestoneId?: number },
  taskId?: number,
): Promise<TaskGoalLink> {
  const { projectId, milestoneId } = input;

  if (milestoneId !== undefined) {
    const milestone =
      Number.isSafeInteger(milestoneId) && milestoneId > 0
        ? await db.milestone.findUnique({
            where: { id: milestoneId },
            select: { projectId: true },
          })
        : null;
    if (!milestone) {
      throw new ValidationError(
        `マイルストーン(ID: ${milestoneId})が見つかりません`,
        'MILESTONE_NOT_FOUND',
      );
    }
    if (projectId === undefined) return { projectId: milestone.projectId };
    if (projectId !== milestone.projectId) {
      throw new ValidationError(
        `マイルストーン(ID: ${milestoneId})はゴール(ID: ${milestone.projectId})のもので、指定されたゴール(ID: ${projectId})と一致しません`,
        'MILESTONE_GOAL_MISMATCH',
      );
    }
    return {};
  }

  // NOTE: PATCH cannot send a null milestoneId, so rejecting here would make it
  // impossible to move a task to a goal; the old milestone is dropped instead.
  if (projectId !== undefined && taskId !== undefined) {
    const task = await db.task.findUnique({
      where: { id: taskId },
      select: { milestone: { select: { projectId: true } } },
    });
    if (task?.milestone && task.milestone.projectId !== projectId) return { milestoneId: null };
  }
  return {};
}
