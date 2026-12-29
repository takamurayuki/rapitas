/**
 * task-update-effects
 *
 * What follows a task write: labels, behaviour records, parent roll-ups,
 * notifications and the realtime broadcast. The write itself is task-mutations'.
 */
import { PrismaClient } from '../../generated/prisma-postgres';
import { createLogger } from '../../config/logger';
import { isApiRecoveryMode } from '../system/api-recovery-mode';
import { UserBehaviorService } from '../../src/services/user-behavior-service';
import { notifyTaskCompleted, createNotification } from '../communication/notification-service';
import { onGeneratedTaskCompleted } from '../scheduling/recurring-task-service';
import { replaceTaskLabels } from './task-label-replace';
import { syncParentStatusFromSubtasks } from './task-parent-status-sync';
import { realtimeService } from '../communication/realtime-service';
import { syncTaskToCalendar } from '../scheduling/task-calendar-sync';
import { resolveSearchMissForTask } from '../search/search-miss-service';
import { TASK_FULL_INCLUDE } from './task-include';
import type { UpdateTaskInput } from './task-mutation.types';

type PrismaInstance = InstanceType<typeof PrismaClient>;

// NOTE: Same logger name as before the split; log suppression rules match on it.
const logger = createLogger('task-mutations');

/**
 * Recalculates a parent's actualHours as the sum of its subtasks' actualHours.
 *
 * The parent's stored work time must always reflect the subtask total once
 * subtasks carry their own hours, so both the create and update paths call this.
 *
 * @param prisma - Prisma client instance / Prismaクライアント
 * @param parentId - Parent task ID / 親タスクID
 */
export async function recalcParentActualHours(prisma: PrismaInstance, parentId: number) {
  const siblings = await prisma.task.findMany({
    where: { parentId },
    select: { actualHours: true },
  });
  const parentActual = siblings.reduce((sum, s) => sum + (s.actualHours ?? 0), 0);
  await prisma.task.update({
    where: { id: parentId },
    data: { actualHours: parentActual > 0 ? parentActual : null },
  });
}

/** Arguments of {@link applyTaskUpdateEffects}. */
export interface TaskUpdateEffectsInput {
  taskId: number;
  fields: Omit<UpdateTaskInput, 'labelIds' | 'expectedCriteriaRevision'>;
  labelIds: number[] | undefined;
  currentTask: { status: string; parentId: number | null };
}

/**
 * Run everything that follows the task write.
 *
 * @param prisma - Prisma client / Prismaクライアント
 * @param input - The update and the values before it / 更新内容と更新前の値
 * @returns Updated task with full includes / フルインクルード付きの更新タスク
 */
export async function applyTaskUpdateEffects(
  prisma: PrismaInstance,
  { taskId, fields, labelIds, currentTask }: TaskUpdateEffectsInput,
) {
  // Update labels.
  // NOTE(#1330 review): Through replaceTaskLabels, not a bare deleteMany +
  // createMany. This path had the SAME unsafe pair as PUT /tasks/:id/labels,
  // and fixing only that route left the one users actually hit — every task
  // edit that touches labels — still able to delete every label and then fail
  // to write the new ones, leaving the task with none.
  if (labelIds !== undefined) {
    await replaceTaskLabels(prisma, taskId, labelIds);
  }

  const updatedTask = await prisma.task.findUnique({
    where: { id: taskId },
    include: TASK_FULL_INCLUDE,
  });

  // Record user behavior (parent tasks only)
  if (!currentTask?.parentId && updatedTask && !isApiRecoveryMode()) {
    if (fields.status && currentTask?.status !== fields.status) {
      if (fields.status === 'in-progress' && currentTask?.status !== 'in-progress') {
        await UserBehaviorService.recordTaskStarted(taskId, updatedTask);
      } else if (fields.status === 'done' && currentTask?.status !== 'done') {
        // Instrumentation for the complete-triggered event-loop stall bursts
        // (2026-09-05 17:47, concern #514): WARN any completion hook >1s.
        const timedWarn = async <T>(label: string, run: () => Promise<T>): Promise<T> => {
          const t0 = Date.now();
          try {
            return await run();
          } finally {
            const tookMs = Date.now() - t0;
            if (tookMs > 1000) logger.warn({ taskId, label, tookMs }, 'Slow completion hook');
          }
        };
        await timedWarn('recordTaskCompleted', () =>
          UserBehaviorService.recordTaskCompleted(taskId, updatedTask),
        );
        notifyTaskCompleted(taskId, updatedTask.title).catch((err) => {
          logger.warn({ err, taskId }, 'Failed to send task completion notification');
        });
        // Trigger next recurring task generation if this was a generated task
        onGeneratedTaskCompleted(prisma, updatedTask).catch((err) => {
          logger.warn({ err, taskId }, 'Failed to generate next recurring task');
        });
        // NOTE: Auto-extract knowledge from completed tasks — connects Task → KnowledgeEntry.
        import('../memory/task-knowledge-extractor')
          .then(({ extractKnowledgeFromTask }) => {
            void timedWarn('extractKnowledge', () => extractKnowledgeFromTask(taskId)).catch(
              (err) => {
                logger.warn({ err, taskId }, 'Failed to extract knowledge from completed task');
              },
            );
          })
          .catch((err) => {
            // NOTE: Unlike the inner catch above (which logs an extraction
            // failure), this outer catch fires when the extractor MODULE
            // itself couldn't even be imported. Without this log there was
            // zero signal that knowledge extraction never ran at all for
            // this completed task.
            logger.warn({ err, taskId }, 'Failed to load knowledge extractor module');
          });
        // Goal tasks the person runs: tell them what comes next (never throws).
        if (updatedTask.projectId) {
          import('../goals/goal-task-notice')
            .then(({ notifyNextGoalTask }) => notifyNextGoalTask(taskId, { db: prisma }))
            .catch((err) => {
              logger.warn({ err, taskId }, 'Failed to load goal task notice module');
            });
        }
      }
    }

    if (
      fields.title ||
      fields.description !== undefined ||
      fields.priority ||
      fields.themeId !== undefined
    ) {
      await UserBehaviorService.recordBehavior('task_updated', {
        taskId,
        themeId: updatedTask.themeId ?? undefined,
        metadata: {
          changes: {
            title: fields.title !== undefined,
            description: fields.description !== undefined,
            priority: fields.priority !== undefined,
            themeId: fields.themeId !== undefined,
          },
        },
      });
    }
  }

  // NOTE: When a subtask's actualHours is updated, recalculate the parent's
  // actualHours as the sum of all sibling actualHours so the parent always
  // reflects total time spent across its subtasks.
  if (fields.actualHours !== undefined && currentTask.parentId) {
    await recalcParentActualHours(prisma, currentTask.parentId);
  }

  // NOTE: When a subtask's status changes, recompute the parent's status from
  // all sibling statuses. See task-parent-status-sync.ts for the rule and why
  // it defers 'done' to onSubtaskCompleted for workflow-managed parents.
  if (fields.status !== undefined && currentTask.parentId) {
    await syncParentStatusFromSubtasks(prisma, currentTask.parentId);
  }

  // Subtask completion: when a SUBTASK (has parentId) is marked done via the
  // task API, check whether all siblings are done and finalize the parent.
  // NOTE: this MUST live outside the `!currentTask?.parentId` (parent-only)
  // block above — it was previously nested inside it with a contradictory
  // `currentTask?.parentId` guard, making it dead code that never ran, so a
  // split parent was never driven to completion after its subtasks finished.
  if (fields.status === 'done' && currentTask?.parentId && updatedTask && !isApiRecoveryMode()) {
    const parentId = currentTask.parentId;
    import('../workflow/subtask-completion-handler')
      .then(({ onSubtaskCompleted }) => {
        onSubtaskCompleted(taskId).catch((err) => {
          // FAIL RECOVERABLE, not silent: onSubtaskCompleted is the ONLY driver of
          // parent finalization, and it fires again only when a SIBLING completes.
          // If this is the last sibling, a swallowed failure here would strand the
          // parent forever with no further trigger. Notify so a human can retry
          // finalization (via the parent task) instead of it silently vanishing.
          logger.warn({ err, taskId, parentId }, 'Failed to handle subtask completion');
          createNotification({
            type: 'system',
            title: 'サブタスク完了処理に失敗',
            message: `サブタスク #${taskId} の完了処理でエラーが発生しました。親タスク #${parentId} が完了しない場合は手動確認してください。`,
            link: `/tasks?taskId=${parentId}`,
            metadata: { taskId, parentId, reason: 'subtask_completion_handler_failed' },
          }).catch(() => {});
        });
      })
      .catch(() => {});
  }

  // NOTE: Resolve linked SearchMiss records when a task is marked done.
  // SearchMiss is task-hierarchy-agnostic, so this fires for both parent tasks and subtasks.
  if (fields.status === 'done') {
    resolveSearchMissForTask(prisma, taskId).catch((err) => {
      logger.warn({ err, taskId }, 'Failed to resolve search miss for task');
    });
  }

  // NOTE: The acceptance_criteria_changed activity (the repair window's reset,
  // task 672) is now written by writeTaskCriteria, with before/after/actor.

  // NOTE: Broadcast task update via SSE — enables real-time sync across all connected clients.
  if (updatedTask) {
    const eventType =
      fields.status === 'done'
        ? 'task_completed'
        : fields.status
          ? 'task_status_changed'
          : 'task_updated';

    realtimeService.sendTaskUpdate(taskId, eventType, {
      taskId,
      status: updatedTask.status,
      title: updatedTask.title,
      priority: updatedTask.priority,
      themeId: updatedTask.themeId,
      timestamp: new Date().toISOString(),
    });

    // NOTE: Bidirectional sync — task dueDate changes propagate to calendar events.
    if (fields.dueDate !== undefined && !isApiRecoveryMode()) {
      syncTaskToCalendar(taskId, updatedTask.dueDate, updatedTask.title).catch((err) => {
        logger.warn({ err, taskId }, 'Task-to-calendar sync failed');
      });
    }
  }

  return updatedTask;
}
