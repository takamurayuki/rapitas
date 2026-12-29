/**
 * TaskCreateHelpers
 *
 * Internal helpers for creating subtasks and parent tasks.
 * Called exclusively by task-mutations.ts — not part of the public API.
 */
import { PrismaClient, Prisma } from '../../generated/prisma-postgres';
import { createLogger } from '../../config/logger';
import { scopeFieldsForWrite } from './task-spec-requirements';

/**
 * 範囲外 and 成果物 for an insert, only when given: an insert that does not
 * set them leaves the columns out, so it looks like every older task.
 * userAcceptanceChecks is written by its own branch above.
 */
const createScope = (data: {
  outOfScope?: string[];
  startConditions?: string[];
  deliverable?: string;
}) => ({
  ...(data.outOfScope && data.outOfScope.length > 0 && { outOfScope: data.outOfScope }),
  ...(data.startConditions &&
    data.startConditions.length > 0 && { startConditions: data.startConditions }),
  ...(data.deliverable && { deliverable: data.deliverable }),
});
import { isApiRecoveryMode } from '../system/api-recovery-mode';
import { getInsensitiveMode } from '../../config/db-provider';
import { UserBehaviorService } from '../../src/services/user-behavior-service';
import { scopeTestCriteria } from '../intake/criteria-autofix';
import { assignInitialWorkflowMode } from './task-create-workflow-mode';
import { inheritWorkspace } from '../tenancy/parent-workspace';
import { withThemeGoal } from './task-theme-goal';
import { resolveChildGoalLink } from './parent-goal-fields';
import { TASK_FULL_INCLUDE } from './task-mutations';
import type { CreateTaskInput } from './task-mutations';

type PrismaInstance = InstanceType<typeof PrismaClient>;

/**
 * The one TaskCompanion call made here. Typed locally so this file does not
 * depend on the generated client having been regenerated for the model yet.
 */
interface CompanionInsertClient {
  taskCompanion: {
    create(args: {
      data: { taskId: number; origin: string; workspaceId?: number };
    }): Promise<unknown>;
  };
}

const logger = createLogger('task-create-helpers');

function titleEqualsFilter(title: string) {
  return { equals: title, ...getInsensitiveMode() };
}

/** The create fields, with whole-suite demands in the criteria narrowed. */
function withScopedCriteria<T extends { acceptanceCriteria?: string[] }>(
  title: string,
  data: T,
): T {
  const asked = data.acceptanceCriteria;
  if (!asked) return data;
  const scoped = scopeTestCriteria(asked);
  if (scoped.every((text, i) => text === asked[i])) return data;
  logger.info(
    { title, before: asked, after: scoped },
    '[task-create-helpers] Narrowed whole-suite criteria',
  );
  return { ...data, acceptanceCriteria: scoped };
}

/**
 * Creates a subtask under an existing parent, preventing duplicates via Serializable transaction.
 *
 * @param prisma - Prisma client instance / Prismaクライアント
 * @param parentId - Parent task ID / 親タスクID
 * @param title - Subtask title / サブタスクタイトル
 * @param labelIds - Optional label IDs to attach / 付与するラベルID
 * @param data - Remaining create fields / 残りの作成フィールド
 * @returns Created or existing duplicate subtask / 作成済みまたは重複サブタスク
 * @throws {Error} When parent task does not exist / 親タスクが存在しない場合
 */
export async function createSubtask(
  prisma: PrismaInstance,
  parentId: number,
  title: string,
  labelIds: number[] | undefined,
  input: Omit<CreateTaskInput, 'title' | 'parentId' | 'labelIds'>,
) {
  const data = withScopedCriteria(title, input);
  const parentTask = await prisma.task.findUnique({
    where: { id: parentId },
    select: { id: true, workspaceId: true, projectId: true, milestoneId: true },
  });

  if (!parentTask) {
    throw new Error(`親タスク(ID: ${parentId})が見つかりません`);
  }

  // NOTE: The parent's goal and milestone come first; the theme's goal fills in
  // only when neither the request nor the parent names one.
  const goalLink = await withThemeGoal(prisma, {
    themeId: data.themeId,
    ...resolveChildGoalLink(data, parentTask),
  });

  return prisma.$transaction(
    async (tx) => {
      const existingSubtask = await tx.task.findFirst({
        // HACK(agent): Prisma's StringFilter type doesn't support runtime conditional mode property
        where: { parentId, title: titleEqualsFilter(title) } as Prisma.TaskWhereInput,
      });

      if (existingSubtask) {
        logger.info(
          `[task-create-helpers] Duplicate subtask prevented: "${title}" for parent ${parentId}`,
        );
        return tx.task.findUnique({
          where: { id: existingSubtask.id },
          include: TASK_FULL_INCLUDE,
        });
      }

      const task = await tx.task.create({
        data: {
          title,
          ...(data.description && { description: data.description }),
          status: data.status ?? 'todo',
          priority: data.priority ?? 'medium',
          ...(data.labels && { labels: data.labels }),
          ...(data.estimatedHours && { estimatedHours: data.estimatedHours }),
          ...(data.actualHours && { actualHours: data.actualHours }),
          ...(data.dueDate && { dueDate: new Date(data.dueDate) }),
          ...(data.subject && { subject: data.subject }),
          parentId,
          // NOTE: Copied from the parent explicitly — the workspace extension
          // stamps a workspace only when the request carries one, so a
          // sessionless request (the agent, a page without its cookie) used to
          // leave the subtask NULL and invisible to the parent's signed-in
          // owner. Inside a scoped request the extension overrides this with
          // the same value, since the parent was found inside that scope.
          ...inheritWorkspace(parentTask),
          ...goalLink,
          ...(data.themeId !== undefined && { themeId: data.themeId }),
          ...(data.isDeveloperMode !== undefined && { isDeveloperMode: data.isDeveloperMode }),
          ...(data.isAiTaskAnalysis !== undefined && { isAiTaskAnalysis: data.isAiTaskAnalysis }),
          // NOTE: Structured spec stored as JSON-array strings, mirroring `labels`.
          ...(data.goals && data.goals.length > 0 && { goals: JSON.stringify(data.goals) }),
          ...(data.constraints &&
            data.constraints.length > 0 && { constraints: JSON.stringify(data.constraints) }),
          ...(data.acceptanceCriteria &&
            data.acceptanceCriteria.length > 0 && {
              acceptanceCriteria: JSON.stringify(data.acceptanceCriteria),
            }),
          ...scopeFieldsForWrite(createScope(data)),
        },
      });

      if (labelIds && labelIds.length > 0) {
        await tx.taskLabel.createMany({
          data: labelIds.map((labelId: number) => ({ taskId: task.id, labelId })),
        });
      }

      return tx.task.findUnique({
        where: { id: task.id },
        include: TASK_FULL_INCLUDE,
      });
    },
    { isolationLevel: 'Serializable' },
  );
}

/**
 * Creates a top-level (parent) task and auto-assigns workflow mode from complexity analysis.
 *
 * @param prisma - Prisma client instance / Prismaクライアント
 * @param title - Task title / タスクタイトル
 * @param labelIds - Optional label IDs to attach / 付与するラベルID
 * @param data - Remaining create fields / 残りの作成フィールド
 * @returns Created task with full includes / フルインクルード付きの作成タスク
 */
function parentTaskData(
  title: string,
  input: Omit<CreateTaskInput, 'title' | 'parentId' | 'labelIds'>,
) {
  const data = withScopedCriteria(title, input);
  const taskData = {
    title,
    ...(data.description && { description: data.description }),
    status: data.status ?? 'todo',
    priority: data.priority ?? 'medium',
    ...(data.labels && { labels: data.labels }),
    ...(data.estimatedHours && { estimatedHours: data.estimatedHours }),
    ...(data.actualHours && { actualHours: data.actualHours }),
    ...(data.dueDate && { dueDate: new Date(data.dueDate) }),
    ...(data.subject && { subject: data.subject }),
    ...(data.projectId && { projectId: data.projectId }),
    ...(data.milestoneId && { milestoneId: data.milestoneId }),
    ...(data.themeId !== undefined && { themeId: data.themeId }),
    ...(data.isDeveloperMode !== undefined && { isDeveloperMode: data.isDeveloperMode }),
    ...(data.isAiTaskAnalysis !== undefined && { isAiTaskAnalysis: data.isAiTaskAnalysis }),
    // NOTE: Structured spec stored as JSON-array strings, mirroring `labels`.
    ...(data.goals && data.goals.length > 0 && { goals: JSON.stringify(data.goals) }),
    ...(data.constraints &&
      data.constraints.length > 0 && { constraints: JSON.stringify(data.constraints) }),
    ...(data.acceptanceCriteria &&
      data.acceptanceCriteria.length > 0 && {
        acceptanceCriteria: JSON.stringify(data.acceptanceCriteria),
      }),
    // NOTE: Only when there are some, so every other caller's insert is
    // unchanged and an older task simply has no value (no migration).
    ...(data.userAcceptanceChecks &&
      data.userAcceptanceChecks.length > 0 && {
        userAcceptanceChecks: JSON.stringify(data.userAcceptanceChecks),
      }),
    ...scopeFieldsForWrite(createScope(data)), // 範囲外・成果物 (#1555)
    ...(data.originRecord && { activityLogs: { create: data.originRecord } }),
  };

  return taskData;
}

type ParentTaskCreateDb = Pick<PrismaInstance, 'task' | 'theme' | 'project'>;

/** 自動分割の後続を通常のトップレベル起票と同じ規則で挿入する。 */
export async function insertParentTask(
  db: ParentTaskCreateDb,
  input: Omit<CreateTaskInput, 'parentId' | 'labelIds' | 'companion'>,
) {
  const data = parentTaskData(input.title, await withThemeGoal(db, input));
  return db.task.create({ data });
}

export async function createParentTask(
  prisma: PrismaInstance,
  title: string,
  labelIds: number[] | undefined,
  input: Omit<CreateTaskInput, 'title' | 'parentId' | 'labelIds'>,
) {
  const taskData = parentTaskData(title, await withThemeGoal(prisma, input));
  const companion = input.companion;
  const task = companion
    ? // NOTE: One transaction holding exactly the two inserts, so a task ラピ
      // accompanies never exists without its TaskCompanion row (design 4.3).
      // Nothing else runs inside it — the global-client writes below
      // (behaviour, complexity) stay outside, so SQLite's single writer is
      // never waited on from within. The row is not a nested write because
      // it has no foreign key to Task (it must outlive a deleted task, see
      // task-deletion.ts), and an explicit insert is also what lets it carry
      // the task's workspace: nested writes bypass the workspace extension.
      await prisma.$transaction(async (tx) => {
        const created = await tx.task.create({ data: taskData });
        await (tx as unknown as CompanionInsertClient).taskCompanion.create({
          data: { taskId: created.id, origin: companion.origin, ...inheritWorkspace(created) },
        });
        return created;
      })
    : await prisma.task.create({ data: taskData });

  if (labelIds && labelIds.length > 0) {
    await prisma.taskLabel.createMany({
      data: labelIds.map((labelId: number) => ({ taskId: task.id, labelId })),
    });
  }

  const createdTask = await prisma.task.findUnique({
    where: { id: task.id },
    include: TASK_FULL_INCLUDE,
  });

  if (createdTask)
    await finishParentTaskCreation(prisma, createdTask, title, withScopedCriteria(title, input));
  return createdTask;
}

export async function finishParentTaskCreation(
  prisma: PrismaInstance,
  createdTask: Prisma.TaskGetPayload<{ include: typeof TASK_FULL_INCLUDE }>,
  title: string,
  data: Omit<CreateTaskInput, 'title'>,
) {
  if (!isApiRecoveryMode()) {
    await UserBehaviorService.recordTaskCreated(createdTask.id, createdTask);

    await assignInitialWorkflowMode(prisma, createdTask, title, data);
  }
}
