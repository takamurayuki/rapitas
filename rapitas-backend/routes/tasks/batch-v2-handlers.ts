/**
 * batch-v2-handlers
 *
 * The request handlers the v2 batch API dispatches to, keyed by `METHOD:/path` pattern.
 * Not responsible for parsing batch requests or dispatching them (batch-v2).
 */
import { Elysia } from 'elysia';
import { prisma } from '../../config';
import { cacheService, CacheKeys } from '../../services/core/cache-service';
import { PrismaOptimizer, QueryOptimizers } from '../../utils/database/prisma-optimization';
import { deleteTaskWithTrash } from '../../services/task/task-deletion';
import {
  AppError,
  errorHandler,
  NotFoundError,
  ValidationError,
} from '../../middleware/error-handler';
import { isValidEntityId } from '../../utils/common/id-validation';
import { writeBlockedTaskWithReason } from '../../services/workflow/blocked-task-write';
import { MANUAL_BLOCK_BATCH_CAUSE } from '../../services/workflow/blocked-write-causes';
import { taskCreateRoute } from './task-create-route';

export type HandlerContext = {
  query?: Record<string, string>;
  params?: Record<string, string>;
  body?: unknown;
};

export const requestHandlers = new Map<string, (params: HandlerContext) => Promise<unknown>>();

/**
 * Parse a task id from a batch path segment, refusing anything non-numeric.
 *
 * NOTE(#1335 review): every id-taking handler here did a bare `parseInt` and
 * handed the result to Prisma, so `/tasks/abc` sent `NaN` into the query
 * layer. Prisma rejects that, and the batch API therefore disagreed with the
 * direct route, which answers 400 from its own `isNaN` check. Validating
 * before the DB keeps the two consistent and keeps NaN out of the database
 * layer entirely — a test asserting what NaN *did* downstream was pinning the
 * defect rather than the contract.
 *
 * @param raw - The `:id` path segment / パスの :id 部分
 * @returns The parsed id / 解析した id
 * @throws {ValidationError} When it is not a number / 数値でない場合
 */
function parseTaskId(raw: string): number {
  // NOTE(#1335 review): `isValidEntityId`, not `parseInt` + isNaN. parseInt
  // stops at the first character it cannot read, so `/tasks/5abc` and
  // `/tasks/5e2` both resolved to row 5 — a PATCH or DELETE naming one
  // resource would have modified another. Shared with the direct route and
  // with db-helpers' parseId so there is one definition of a usable id.
  if (!isValidEntityId(raw)) throw new ValidationError(`Invalid task id: ${raw}`);
  return Number(raw);
}

/** Whether the raw body sets status to blocked, as a value or as Prisma's `{ set }` form. */
function setsBlocked(data: unknown): boolean {
  const status = (data as { status?: unknown } | null | undefined)?.status;
  if (typeof status !== 'object' || status === null) return status === 'blocked';
  return (status as { set?: unknown }).set === 'blocked';
}

/** Write the hold with its reason row, then read back in the PATCH response shape. */
async function blockFromBatch(
  taskId: number,
  data: NonNullable<Parameters<typeof prisma.task.update>[0]['data']>,
) {
  await writeBlockedTaskWithReason(prisma, {
    taskId,
    data,
    cause: MANUAL_BLOCK_BATCH_CAUSE,
    reason: 'バッチ更新で状態がブロックに指定されました。',
    actor: 'user',
    phase: 'manual',
    source: 'batch-v2',
  });
  return prisma.task.findUnique({
    where: { id: taskId },
    ...QueryOptimizers.taskWithRelations(),
  } as Parameters<typeof prisma.task.findUnique>[0]);
}

function registerHandler(pattern: string, handler: (params: HandlerContext) => Promise<unknown>) {
  requestHandlers.set(pattern, handler);
}

registerHandler('GET:/tasks', async (context) => {
  const { query } = context;
  const cacheKey = CacheKeys.taskList(query ?? {});

  const cached = await cacheService.get(cacheKey);
  if (cached) {
    return { data: cached, cached: true };
  }

  const {
    categoryId,
    status,
    since,
    cursor,
    limit = '20',
    search,
    projectId,
    priority,
  } = query as Record<string, string>;

  const where: Record<string, unknown> = {};
  if (categoryId) where.categoryId = parseInt(categoryId);
  if (status) where.status = status;
  if (projectId) where.projectId = parseInt(projectId);
  if (priority) where.priority = priority;

  // Incremental update
  if (since) {
    const results = await PrismaOptimizer.parallelQueries({
      tasks: prisma.task.findMany({
        where: {
          ...where,
          updatedAt: { gte: new Date(since) },
        },
        ...QueryOptimizers.taskWithRelations(),
        orderBy: { updatedAt: 'desc' },
      } as Parameters<typeof prisma.task.findMany>[0]),
      totalCount: prisma.task.count({ where }),
      activeIds: prisma.task.findMany({
        where,
        select: { id: true },
      }),
    });

    const result = {
      tasks: results.tasks,
      totalCount: results.totalCount,
      activeIds: results.activeIds.map((t: { id: number }) => t.id),
      since,
      incremental: true,
    };

    // Short-lived cache (incremental updates change frequently)
    await cacheService.set(cacheKey, result, CacheKeys.TTL.SHORT);
    return result;
  }

  if (search) {
    const searchQuery = QueryOptimizers.searchTasks(search, where);
    const results = await prisma.task.findMany({
      ...searchQuery,
      ...PrismaOptimizer.cursorPagination(cursor, parseInt(limit)),
      orderBy: { createdAt: 'desc' },
    } as Parameters<typeof prisma.task.findMany>[0]);

    const formatted = PrismaOptimizer.formatCursorResults(results, parseInt(limit));
    await cacheService.set(cacheKey, formatted, CacheKeys.TTL.MEDIUM);
    return formatted;
  }

  const results = await prisma.task.findMany({
    where,
    ...QueryOptimizers.taskWithRelations(),
    ...PrismaOptimizer.cursorPagination(cursor, parseInt(limit)),
    orderBy: { createdAt: 'desc' },
  } as Parameters<typeof prisma.task.findMany>[0]);

  const formatted = PrismaOptimizer.formatCursorResults(results, parseInt(limit));
  await cacheService.set(cacheKey, formatted, CacheKeys.TTL.MEDIUM);
  return formatted;
});

registerHandler('GET:/tasks/:id', async (context) => {
  const { params } = context;
  const id = parseTaskId(params!.id);
  const cacheKey = CacheKeys.task(params!.id);

  const cached = await cacheService.get(cacheKey);
  if (cached) {
    return { data: cached, cached: true };
  }

  const task = await prisma.task.findUnique({
    where: { id },
    ...QueryOptimizers.taskWithRelations(),
  } as Parameters<typeof prisma.task.findUnique>[0]);

  // NOTE(#1335): 404, matching the Elysia route. These are two separate
  // implementations of `GET /tasks/:id` and both answered 200 with a null
  // body for a missing id; fixing one and not the other would leave the batch
  // API disagreeing with the direct route about whether a task exists. The
  // dispatcher maps a thrown AppError to `status: err.status`, so this
  // surfaces as a per-request 404 rather than failing the whole batch.
  if (!task) throw new NotFoundError(`Task ${id} not found`);

  await cacheService.set(cacheKey, task, CacheKeys.TTL.MEDIUM);
  return task;
});

registerHandler('GET:/statistics/tasks', async () => {
  const cacheKey = CacheKeys.statistics('tasks');

  const cached = await cacheService.get(cacheKey);
  if (cached) {
    return { data: cached, cached: true };
  }

  const stats = await QueryOptimizers.getTaskStatistics(prisma, {});

  await cacheService.set(cacheKey, stats, CacheKeys.TTL.LONG);
  return stats;
});

// NOTE: The batch calls the POST /tasks route itself, so validation, unknown
// column stripping and creation rules cannot drift apart (task 2230).
// errorHandler is required: without it the route's AppError answers 500.
const createApp = new Elysia().use(errorHandler).use(taskCreateRoute);

registerHandler('POST:/tasks', async (context) => {
  const res = await createApp.handle(
    new Request('http://localhost/', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(context.body),
    }),
  );
  const text = await res.text();
  const payload = text ? JSON.parse(text) : null;
  if (!res.ok) {
    const message = [payload?.error, payload?.details].filter(Boolean).join(': ');
    throw new AppError(res.status, message, payload?.code);
  }

  // Invalidate related caches
  await cacheService.clear('tasks:');
  await cacheService.clear('stats:');

  if (!payload) return payload;
  // NOTE: The batch answers with the task alone; the filing advice stays on POST /tasks.
  const { filingIssues: _issues, filingGaps: _gaps, filingNotes: _notes, ...task } = payload;
  return task;
});

registerHandler('PATCH:/tasks/:id', async (context) => {
  const { params, body } = context;
  const id = parseTaskId(params!.id);
  const data = body as Parameters<typeof prisma.task.update>[0]['data'];
  const task = setsBlocked(data)
    ? await blockFromBatch(id, data)
    : await prisma.task.update({
        where: { id },
        data,
        ...QueryOptimizers.taskWithRelations(),
      } as Parameters<typeof prisma.task.update>[0]);

  // Invalidate specific task cache
  await cacheService.delete(CacheKeys.task(params!.id));
  await cacheService.clear('tasks:');
  await cacheService.clear('stats:');

  return task;
});

registerHandler('DELETE:/tasks/:id', async (context) => {
  const { params } = context;
  const id = parseTaskId(params!.id);

  // NOTE(#1330): Through the choke point, not `prisma.task.delete`. This
  // handler used to delete directly, so a task the single-task route refuses
  // as protected was removed here instead — with no trash copy to restore
  // from and no measurement snapshot, while the cascade took 43 relations.
  // A batch request is not a reason to skip a guard.
  const result = await deleteTaskWithTrash(id, 'user');
  if (result.outcome === 'protected') {
    throw new Error('保護されたタスクは削除できません');
  }
  if (result.outcome === 'not_found') {
    throw new Error('タスクが見つかりません');
  }

  // Invalidate caches
  await cacheService.delete(CacheKeys.task(params!.id));
  await cacheService.clear('tasks:');
  await cacheService.clear('stats:');

  return { success: true, trashId: result.trashId };
});
