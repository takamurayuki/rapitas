/**
 * task-meta-routes
 *
 * Auxiliary task reads: smoke test, terminal context and statistics.
 * Mounted under `/tasks` by tasks.ts; task list/detail reads live elsewhere.
 */
import { Elysia, t } from 'elysia';
import { prisma } from '../../../config/database';
import { isValidEntityId } from '../../../utils/common/id-validation';
import { createLogger } from '../../../config/logger';
import { getProjectRoot } from '../../../config';
import { QueryOptimizers } from '../../../utils/database/prisma-optimization';

const logger = createLogger('tasks');

/** Test, terminal-context and statistics routes. */
export const taskMetaRoutes = new Elysia()
  // Test endpoint
  .get('/test', async () => {
    return { message: 'test endpoint working' };
  })

  // Resolve the working directory + label for an integrated terminal opened
  // from a task: prefer the task's active git worktree, else its configured
  // working directory, else the repo root.
  .get(
    '/:id/terminal-context',
    async ({ params, set }) => {
      if (!isValidEntityId(params.id)) {
        set.status = 400;
        return { error: 'Invalid task id' };
      }
      const id = Number(params.id);
      const task = await prisma.task.findUnique({
        where: { id },
        select: {
          title: true,
          workingDirectory: true,
          theme: { select: { workingDirectory: true } },
        },
      });
      if (!task) {
        set.status = 404;
        return { error: 'Task not found' };
      }
      const session = await prisma.agentSession.findFirst({
        where: { worktreePath: { not: null }, config: { taskId: id } },
        orderBy: { id: 'desc' },
        select: { worktreePath: true },
      });
      // Resolution order: active worktree → task dir → theme dir → repo root.
      const cwd =
        session?.worktreePath ||
        task.workingDirectory ||
        task.theme?.workingDirectory ||
        getProjectRoot();
      return { cwd, title: task.title };
    },
    { params: t.Object({ id: t.String() }) },
  )

  // Get task statistics
  .get('/statistics', async ({ set }) => {
    try {
      // byCategory used to be computed by loading every top-level task's
      // theme relation into JS (`findMany` with no `take`) — an O(task count)
      // query that got slower as the table grew and was the single heaviest
      // request this endpoint made (holding a connection open long enough to
      // trip the frontend's 15s api-client timeout under load). themeId is
      // indexed (see schema/core.prisma's @@index([themeId])), so grouping by
      // it is a proper DB-side aggregate; themes themselves are few enough
      // (tens, not thousands) to load in full and join in JS.
      const [stats, themeCounts, themes] = await Promise.all([
        QueryOptimizers.getTaskStatistics(prisma, { parentId: null }),
        prisma.task.groupBy({
          by: ['themeId'],
          where: { parentId: null },
          _count: { _all: true },
        }),
        prisma.theme.findMany({ select: { id: true, categoryId: true } }),
      ]);

      const themeIdToCategoryId = new Map(themes.map((t) => [t.id, t.categoryId ?? 0]));
      const byCategory: Record<number, number> = {};
      for (const tc of themeCounts) {
        const catId = tc.themeId != null ? (themeIdToCategoryId.get(tc.themeId) ?? 0) : 0;
        byCategory[catId] = (byCategory[catId] || 0) + tc._count._all;
      }

      return {
        total: stats.total,
        byStatus: stats.byStatus,
        byCategory,
      };
    } catch (error) {
      // NOTE: BUG FIX — this previously returned 200 on failure. The frontend
      // (fetchTaskStatistics in task-api.ts) relies on a non-2xx status to
      // trigger its fallback (recompute stats from GET /tasks); a 200 with an
      // `{error}` body silently bypassed that fallback and returned malformed
      // data (missing total/byStatus/byCategory) to callers instead.
      logger.error({ err: error }, 'Statistics endpoint error');
      set.status = 500;
      return { error: error instanceof Error ? error.message : 'Unknown error' };
    }
  });
