/**
 * goal-weekly-review-store
 *
 * Prisma reads and the weekly record/draft rows for goal-weekly-review. Kept in
 * ActivityLog (taskId null) so deleting all notifications cannot cause a second
 * send or lose the draft. Not responsible for what is announced.
 */
import type { ReviewGoal, WeeklyReviewStore } from './goal-weekly-review';

/** ActivityLog action of the weekly record; its row id is the draft id. */
export const WEEKLY_REVIEW_ACTION = 'goal_weekly_review';

const UNFINISHED = { parentId: null, status: { notIn: ['done', 'cancelled'] } };

/**
 * Prisma-backed store. The import is lazy so the pure logic loads without a DB.
 *
 * @param db - Prisma client; defaults to config/database / 省略時は共有クライアント
 * @returns Store reading Project/Task and writing ActivityLog / DB 読み書き
 */
export async function createPrismaWeeklyReviewStore(db?: unknown): Promise<WeeklyReviewStore> {
  type Client = (typeof import('../../config/database'))['prisma'];
  const prisma = (db ?? (await import('../../config/database')).prisma) as Client;
  return {
    loadUnreviewedGoals: async (since): Promise<ReviewGoal[]> => {
      const open = await prisma.project.findMany({
        where: { tasks: { some: UNFINISHED } },
        select: { id: true },
      });
      // taskId: null lets the (taskId, action, createdAt) index serve this every minute.
      const records = await prisma.activityLog.findMany({
        where: { taskId: null, action: WEEKLY_REVIEW_ACTION, createdAt: { gte: since } },
        select: { projectId: true },
      });
      const reviewed = new Set(records.map((r) => r.projectId));
      const ids = open.map((p) => p.id).filter((id) => !reviewed.has(id));
      if (ids.length === 0) return [];
      return prisma.project.findMany({
        where: { id: { in: ids } },
        select: {
          id: true,
          name: true,
          workspaceId: true,
          milestones: { select: { status: true, dueDate: true } },
          studyConfig: { select: { kindsJson: true } },
          studyResults: { select: { id: true, kindId: true, score: true, solvedOn: true } },
          tasks: {
            where: { parentId: null },
            select: {
              id: true,
              title: true,
              status: true,
              parentId: true,
              agentExecutable: true,
              dueDate: true,
              completedAt: true,
              theme: { select: { isDevelopment: true, workingDirectory: true } },
            },
          },
        },
      });
    },
    // workspaceId is the goal's own: the scheduler runs outside any workspace,
    // and a NULL row would be invisible to the signed-in screen.
    record: async (goalId, workspaceId, metadata, createdAt) =>
      (
        await prisma.activityLog.create({
          data: {
            projectId: goalId,
            workspaceId,
            action: WEEKLY_REVIEW_ACTION,
            metadata: JSON.stringify(metadata),
            createdAt,
          },
          select: { id: true },
        })
      ).id,
    hasNoticeSince: async (type, link, since) =>
      (await prisma.notification.findFirst({
        where: { type, link, createdAt: { gte: since } },
        select: { id: true },
      })) !== null,
    release: async (recordId) => {
      await prisma.activityLog.delete({ where: { id: recordId } });
    },
  };
}
