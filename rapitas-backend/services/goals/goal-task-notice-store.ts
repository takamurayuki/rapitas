/**
 * goal-task-notice-store
 *
 * Prisma reads and send records for goal-task-notice. Sends are recorded in
 * ActivityLog because notifications can all be deleted by the person, which
 * would otherwise allow a second send. Not responsible for what is announced.
 */
import type { GoalTaskStore } from './goal-task-notice';

const TASK_SELECT = {
  id: true,
  title: true,
  status: true,
  parentId: true,
  projectId: true,
  agentExecutable: true,
  dueDate: true,
  createdAt: true,
  theme: { select: { isDevelopment: true, workingDirectory: true } },
  subtasks: { select: { id: true, title: true, status: true, createdAt: true } },
} as const;

/**
 * Prisma-backed store. The import is lazy so the pure logic loads without a DB.
 *
 * @param db - Prisma client; defaults to config/database / 省略時は共有クライアント
 * @returns Store reading Task/Project and writing ActivityLog / DB 読み書き
 */
export async function createPrismaGoalTaskStore(db?: unknown): Promise<GoalTaskStore> {
  type Client = (typeof import('../../config/database'))['prisma'];
  const prisma = (db ?? (await import('../../config/database')).prisma) as Client;
  return {
    loadDueTasks: (from, before) =>
      prisma.task.findMany({
        where: {
          parentId: null,
          projectId: { not: null },
          status: { notIn: ['done', 'cancelled'] },
          dueDate: { gte: from, lt: before },
        },
        select: TASK_SELECT,
      }),
    loadTask: (taskId) => prisma.task.findUnique({ where: { id: taskId }, select: TASK_SELECT }),
    loadGoal: (projectId) =>
      prisma.project.findUnique({
        where: { id: projectId },
        select: { name: true, tasks: { where: { parentId: null }, select: TASK_SELECT } },
      }),
    claim: async (taskId, projectId, action) => {
      const sent = await prisma.activityLog.findFirst({
        where: { taskId, action },
        select: { id: true },
      });
      if (sent) return null;
      const row = await prisma.activityLog.create({
        data: { taskId, projectId, action },
        select: { id: true },
      });
      return row.id;
    },
    hasNoticeSince: async (type, link, since) =>
      (await prisma.notification.findFirst({
        where: { type, link, createdAt: { gte: since } },
        select: { id: true },
      })) !== null,
    release: async (claimId) => {
      await prisma.activityLog.delete({ where: { id: claimId } });
    },
  };
}
