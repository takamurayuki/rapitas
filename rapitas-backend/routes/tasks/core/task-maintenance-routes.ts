/**
 * task-maintenance-routes
 *
 * Bulk cleanup: duplicate subtasks, old completed tasks and subtask deletion.
 * Mounted under `/tasks` by tasks.ts; deletion guards live in task-deletion.
 */
import { Elysia, t } from 'elysia';
import { prisma } from '../../../config/database';
import { ValidationError } from '../../../middleware/error-handler';
import { isValidEntityId } from '../../../utils/common/id-validation';
import { createLogger } from '../../../config/logger';
import { deleteTasksWithTrash } from '../../../services/task/task-deletion';
import {
  cleanupDuplicateSubtasks,
  cleanupAllDuplicateSubtasks,
} from '../../../services/task/task-service';
import { cleanupCompletedTasks } from '../../../services/task/completed-task-cleanup';
import { TASK_NOT_FOUND, INVALID_ID } from '../../../utils/common/error-messages';

const logger = createLogger('tasks');

/** Task cleanup and bulk subtask deletion routes. */
export const taskMaintenanceRoutes = new Elysia()
  // Delete duplicate subtasks (under a specific task)
  .post('/:id/cleanup-duplicates', async (context) => {
    const { params } = context;
    if (!isValidEntityId(params.id)) {
      throw new ValidationError(INVALID_ID);
    }
    const parentId = Number(params.id);

    const parentTask = await prisma.task.findUnique({ where: { id: parentId } });
    if (!parentTask) {
      throw new ValidationError(TASK_NOT_FOUND);
    }

    const deletedIds = await cleanupDuplicateSubtasks(prisma, parentId);
    return {
      success: true,
      deletedCount: deletedIds.length,
      deletedIds,
      message:
        deletedIds.length > 0
          ? `${deletedIds.length}件の重複サブタスクを削除しました`
          : '重複サブタスクはありませんでした',
    };
  })

  // Prune old COMPLETED tasks: keep the most recent N, delete older ones after
  // capturing their knowledge (skip extraction when already recorded). Also
  // removes each task's workflow md files and git worktrees. Manual trigger.
  // Body: { keepRecent?: number, dryRun?: boolean }. Use dryRun first to preview.
  .post(
    '/cleanup-completed',
    async (context) => {
      const body = (context.body ?? {}) as {
        keepRecent?: number;
        dryRun?: boolean;
        themeId?: number | null;
      };
      const result = await cleanupCompletedTasks({
        keepRecent: typeof body.keepRecent === 'number' ? body.keepRecent : undefined,
        dryRun: body.dryRun === true,
        themeId: typeof body.themeId === 'number' ? body.themeId : null,
      });
      const scope = result.themeId !== null ? `テーマ#${result.themeId}` : '全テーマ';
      return {
        success: true,
        message: result.dryRun
          ? `[${scope}] ${result.candidateCount}件が削除対象です（直近${result.keepRecent}件は保持・dryRun）`
          : `[${scope}] ${result.deletedCount}件の完了タスクを削除しました（ナレッジ記録 ${result.knowledgeRecorded} / 記録済み ${result.alreadyRecorded} / サブタスク未完でスキップ ${result.skippedWithOpenSubtasks}）`,
        ...result,
      };
    },
    {
      body: t.Optional(
        t.Object({
          keepRecent: t.Optional(t.Number({ minimum: 0 })),
          dryRun: t.Optional(t.Boolean()),
          themeId: t.Optional(t.Union([t.Number(), t.Null()])),
        }),
      ),
    },
  )

  // Bulk delete duplicate subtasks across all tasks
  .post('/cleanup-all-duplicates', async () => {
    const { deletedIds, affectedParents } = await cleanupAllDuplicateSubtasks(prisma);
    return {
      success: true,
      deletedCount: deletedIds.length,
      deletedIds,
      affectedParentCount: affectedParents.length,
      affectedParentIds: affectedParents,
      message:
        deletedIds.length > 0
          ? `${affectedParents.length}件のタスクから${deletedIds.length}件の重複サブタスクを削除しました`
          : '重複サブタスクはありませんでした',
    };
  })

  // Bulk delete all subtasks under a specific task
  .delete(
    '/:id/subtasks',
    async (context) => {
      const { params } = context;
      if (!isValidEntityId(params.id)) {
        throw new ValidationError(INVALID_ID);
      }
      const parentId = Number(params.id);

      const parentTask = await prisma.task.findUnique({
        where: { id: parentId },
      });

      if (!parentTask) {
        throw new ValidationError(TASK_NOT_FOUND);
      }

      const subtasks = await prisma.task.findMany({
        where: { parentId },
        select: { id: true },
      });

      // NOTE(#1330): Through the choke point, not `deleteMany`. A bulk delete
      // cannot refuse a protected row, write a trash copy, or snapshot
      // measurements, so this route used to destroy all three for every
      // subtask it touched.
      const result = await deleteTasksWithTrash(
        subtasks.map((s: { id: number }) => s.id),
        'user',
      );
      const deletedCount = result.deleted.length;

      logger.info(
        { parentId, deletedCount, refused: result.protected.length },
        '[tasks] Deleted subtasks for parent task',
      );

      return {
        success: true,
        deletedCount,
        // Reported, not swallowed: a caller that asked for 5 and got 3 needs
        // to know two were protected rather than see "success".
        protectedCount: result.protected.length,
        protectedIds: result.protected,
        message:
          deletedCount > 0
            ? `${deletedCount}件のサブタスクを削除しました`
            : '削除するサブタスクがありませんでした',
      };
    },
    {
      params: t.Object({ id: t.String() }),
    },
  )

  // Delete selected subtasks by ID
  .post(
    '/:id/subtasks/delete-selected',
    async ({ params, body }) => {
      if (!isValidEntityId(params.id)) {
        throw new ValidationError(INVALID_ID);
      }
      const parentId = Number(params.id);

      const { subtaskIds } = body as { subtaskIds: number[] };

      if (!subtaskIds || subtaskIds.length === 0) {
        throw new ValidationError('削除するサブタスクが指定されていません');
      }

      const parentTask = await prisma.task.findUnique({
        where: { id: parentId },
      });

      if (!parentTask) {
        throw new ValidationError(TASK_NOT_FOUND);
      }

      // Verify subtasks belong to this parent
      const validSubtasks = await prisma.task.findMany({
        where: { id: { in: subtaskIds }, parentId },
        select: { id: true },
      });

      const validIds = validSubtasks.map((s: { id: number }) => s.id);
      const invalidIds = subtaskIds.filter((id) => !validIds.includes(id));

      if (invalidIds.length > 0) {
        logger.warn(
          `[tasks] Some subtask IDs are invalid or don't belong to parent ${parentId}: ${invalidIds.join(', ')}`,
        );
      }

      // Delete only valid subtasks, through the choke point (#1330) — a
      // `deleteMany` here skipped the protected-task guard, the trash copy and
      // the measurement snapshot for every id it was given.
      const result = await deleteTasksWithTrash(validIds, 'user');

      logger.info(
        { parentId, deletedCount: result.deleted.length, refused: result.protected.length },
        '[tasks] Deleted selected subtasks for parent task',
      );

      return {
        success: true,
        deletedCount: result.deleted.length,
        deletedIds: result.deleted,
        invalidIds,
        protectedCount: result.protected.length,
        protectedIds: result.protected,
        message:
          result.deleted.length > 0
            ? `${result.deleted.length}件のサブタスクを削除しました`
            : '削除するサブタスクがありませんでした',
      };
    },
    {
      params: t.Object({ id: t.String() }),
      body: t.Object(
        {
          subtaskIds: t.Array(t.Number(), { maxItems: 500 }),
        },
        { additionalProperties: false },
      ),
    },
  );
