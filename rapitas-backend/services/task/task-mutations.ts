/**
 * Task Mutations
 *
 * Public API for task creation and updates. Private create helpers live in
 * task-create-helpers.ts; update data and follow-up effects in task-update-*.ts.
 * Does NOT handle suggestions, cleanup utilities, or query-only operations.
 */
import { PrismaClient } from '../../generated/prisma-postgres';
import { buildNotificationI18n } from '../communication/notification-i18n';
import { createSubtask, createParentTask } from './task-create-helpers';
import { TASK_FULL_INCLUDE } from './task-include';
import type { Prisma } from '../../generated/prisma-postgres';
import { syncParentStatusFromSubtasks } from './task-parent-status-sync';
import { writeTaskStatusUpdate } from './task-status-write';
import { writeBlockedTaskWithReasonInTx } from '../workflow/blocked-task-write';
import { buildInboxInvalidation } from '../supervision/decision-inbox-ownership';
import { MANUAL_BLOCK_TASK_UPDATE_CAUSE } from '../workflow/blocked-write-causes';
import { prepareThemeFollow } from '../notes/placement/note-follow';
import { realtimeService } from '../communication/realtime-service';
import type { CriteriaWriteDb } from './task-criteria-write';
import { writeScreenCriteria } from './task-criteria-screen-write';
import { linkTaskToMiss, autoLinkMatchingMisses } from '../search/search-miss-service';
import { withTaskLifecycleLock } from '../workflow/task-lifecycle-lock';
import { buildTaskUpdate } from './task-update-data';
import { applyTaskUpdateEffects, recalcParentActualHours } from './task-update-effects';
import { expireQuestionHold } from '../workflow/question-timeout/question-hold-record';
import type { CreateTaskInput, UpdateTaskInput } from './task-mutation.types';

export { TASK_FULL_INCLUDE } from './task-include';
export type { CreateTaskInput, UpdateTaskInput } from './task-mutation.types';

type PrismaInstance = InstanceType<typeof PrismaClient>;

/**
 * Creates a task (parent or subtask) based on whether parentId is provided.
 *
 * @param prisma - Prisma client instance / Prismaクライアント
 * @param input - Task creation input / タスク作成入力
 * @returns Created task with full includes / フルインクルード付きの作成タスク
 */
export async function createTask(prisma: PrismaInstance, input: CreateTaskInput) {
  const { parentId, title, labelIds, searchMissId, ...rest } = input;

  const task = parentId
    ? await createSubtask(prisma, parentId, title, labelIds, rest)
    : await createParentTask(prisma, title, labelIds, rest);

  // NOTE: A subtask created with actualHours must roll into the parent's
  // total immediately — the update-path rollup never fires for creates.
  if (task && parentId && rest.actualHours) {
    await recalcParentActualHours(prisma, parentId);
  }

  // NOTE: Adding a subtask must recompute the parent's status the same way a
  // subtask status CHANGE does (operator request 2026-09-03) — e.g. a new
  // todo subtask under an all-done parent reopens it to in-progress. The
  // sync's own guards (workflow-managed done deferral, no-op on same status)
  // apply unchanged.
  if (task && parentId) {
    await syncParentStatusFromSubtasks(prisma, parentId);
  }

  if (task) publishTaskCreation(prisma, task, { parentId, title, searchMissId });
  return task;
}

function publishTaskCreation(
  prisma: PrismaInstance,
  task: Prisma.TaskGetPayload<{ include: typeof TASK_FULL_INCLUDE }>,
  { parentId, title, searchMissId }: Pick<CreateTaskInput, 'parentId' | 'title' | 'searchMissId'>,
) {
  // NOTE: Gap resolution — link SearchMiss to the new task so it can be resolved on completion.
  // If searchMissId is provided (task created from SearchMissPanel), link directly.
  // Otherwise, fall back to title-match auto-linking for tasks created via normal flow.
  if (searchMissId) {
    linkTaskToMiss(prisma, searchMissId, task.id).catch(() => {});
  } else {
    autoLinkMatchingMisses(prisma, task.id, title).catch(() => {});
  }

  realtimeService.sendTaskUpdate(task.id, 'task_created', {
    taskId: task.id,
    title: task.title,
    status: task.status,
    parentId: task.parentId,
    timestamp: new Date().toISOString(),
  });

  // Persist a Notification row so the bell shows the new task and the
  // user can jump straight to its detail page. `link: /tasks/:id` is
  // what `NotificationBell` wraps in <Link>, giving us the click-to-
  // navigate behavior for free. Best-effort: a notification failure
  // must NEVER block the actual task creation.
  prisma.notification
    .create({
      data: {
        type: 'task_created',
        title: parentId ? 'サブタスクを作成しました' : 'タスクを作成しました',
        message: task.title,
        link: `/tasks/${task.id}`,
        metadata: JSON.stringify({
          taskId: task.id,
          parentId: task.parentId ?? null,
          i18n: buildNotificationI18n(parentId ? 'task_created_subtask' : 'task_created', {
            taskTitle: task.title,
          }),
        }),
      },
    })
    .catch(() => {
      /* notification failure is non-fatal */
    });
}

/** トランザクションで作成した分割後続の確定後処理。 */
export async function finishSplitTaskCreation(
  prisma: PrismaInstance,
  id: number,
  input: CreateTaskInput,
) {
  const task = await prisma.task.findUnique({ where: { id }, include: TASK_FULL_INCLUDE });
  if (!task) return;
  const { finishParentTaskCreation } = await import('./task-create-helpers');
  await finishParentTaskCreation(prisma, task, input.title, input);
  publishTaskCreation(prisma, task, input);
}

/** Read the task, then write criteria and columns. Returns the values read. */
async function writeTask(
  prisma: PrismaInstance,
  taskId: number,
  fields: Omit<UpdateTaskInput, 'labelIds' | 'expectedCriteriaRevision'>,
  expectedCriteriaRevision: string | undefined,
  humanSource?: string,
) {
  const currentTask = await prisma.task.findUnique({
    where: { id: taskId },
    select: {
      status: true,
      parentId: true,
      workflowStatus: true,
      updatedAt: true,
      workspaceId: true,
      description: true,
    },
  });

  if (!currentTask) {
    throw new Error(`タスク(ID: ${taskId})が見つかりません`);
  }

  // Criteria first, under the jury lock (design 4.5.1): a refusal leaves the request unapplied.
  await writeScreenCriteria(
    prisma as unknown as CriteriaWriteDb,
    taskId,
    fields,
    expectedCriteriaRevision,
  );

  const { updateArgs, completing, completionAt } = buildTaskUpdate(taskId, fields, currentTask);
  // Notes stage 1 (contract 5): deliverables follow only a real change of the effective theme.
  const followTheme = await prepareThemeFollow(prisma, taskId, fields.themeId !== undefined);
  if (fields.status === 'blocked') {
    // NOTE: 停止理由と手動除外の所有権を同時に確定し、片側の記録失敗では全体を戻す。
    const invalidation =
      fields.autoRunExcluded === undefined
        ? null
        : await buildInboxInvalidation(
            prisma,
            taskId,
            fields.autoRunExcluded,
            'PATCH /tasks/:id',
            humanSource,
          );
    await prisma.$transaction(async (tx) => {
      await writeBlockedTaskWithReasonInTx(tx, {
        taskId,
        data: updateArgs.data,
        expected: { updatedAt: currentTask.updatedAt },
        cause: MANUAL_BLOCK_TASK_UPDATE_CAUSE,
        reason: 'タスクの更新操作で状態がブロックに指定されました。',
        actor: 'user',
        phase: 'manual',
        source: 'task-mutations',
      });
      if (invalidation) await tx.assistantAction.create(invalidation);
    });
  } else {
    await writeTaskStatusUpdate(prisma, taskId, updateArgs, fields.status, {
      completing,
      completionAt,
      workspaceId: currentTask.workspaceId ?? null,
      explicitAutoRunExcluded: fields.autoRunExcluded,
      humanSource,
    });
  }
  followTheme();
  return currentTask;
}

/**
 * Updates a task's fields, labels, streaks, and user behavior records.
 *
 * @param prisma - Prisma client instance / Prismaクライアント
 * @param taskId - Task ID to update / 更新するタスクID
 * @param input - Fields to update / 更新フィールド
 * @param opts - humanSource: label of the human source that sent it, if any / 人の発行元
 * @returns Updated task with full includes / フルインクルード付きの更新タスク
 * @throws {Error} When the task is not found / タスクが見つからない場合
 */
export async function updateTask(
  prisma: PrismaInstance,
  taskId: number,
  input: UpdateTaskInput,
  opts: { humanSource?: string } = {},
) {
  const { labelIds, expectedCriteriaRevision, ...fields } = input;
  // NOTE: A description change reads then writes under the lifecycle lock, so
  // another change cannot slip in and skew which sections count as new.
  // Callers must not already hold the lock (it is not re-entrant).
  // NOTE: Setting autoRunExcluded takes a question hold over first, under the
  // same lock the hold is placed in, so no hold lands between the take-over
  // and the write (task 1654). A failure aborts the PATCH.
  const settingExclusion = fields.autoRunExcluded !== undefined;
  const write = async () => {
    if (settingExclusion) await expireQuestionHold(prisma, taskId, 'operator_patch');
    return writeTask(prisma, taskId, fields, expectedCriteriaRevision, opts.humanSource);
  };
  const locked = fields.description !== undefined || settingExclusion;
  const currentTask = locked ? await withTaskLifecycleLock(taskId, write) : await write();

  return applyTaskUpdateEffects(prisma, { taskId, fields, labelIds, currentTask });
}
