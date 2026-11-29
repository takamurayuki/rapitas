/**
 * summary-handler
 *
 * GET /workflow/tasks/:taskId/implementation — read-only. Delegates the
 * assembly to services/workflow/implementation-summary.
 */
import { prisma } from '../../../../config/database';
import { createLogger } from '../../../../config/logger';
import { isValidEntityId } from '../../../../utils/common/id-validation';
import { getImplementationSummary } from '../../../../services/workflow/implementation-summary';

const log = createLogger('routes:workflow:implementation-summary');

/** Minimal Elysia context this handler needs. */
interface ImplementationContext {
  params: { taskId: string };
  set: { status?: number | string };
}

const defaultDeps = {
  taskExists: async (taskId: number) =>
    (await prisma.task.findUnique({ where: { id: taskId }, select: { id: true } })) !== null,
  summarize: getImplementationSummary,
};

/**
 * Return what a task's implementation changed.
 *
 * @param ctx - Elysia handler context with `taskId`. / Elysiaハンドラコンテキスト
 * @param deps - Task lookup and summary reader. / 依存
 * @returns The summary, or an error body with status 400 / 404 / 500. / 要約またはエラー
 */
export async function handleImplementationSummary(
  ctx: ImplementationContext,
  deps: typeof defaultDeps = defaultDeps,
) {
  if (!isValidEntityId(ctx.params.taskId)) {
    ctx.set.status = 400;
    return { success: false, error: 'invalid taskId' };
  }
  const taskId = Number(ctx.params.taskId);
  try {
    if (!(await deps.taskExists(taskId))) {
      ctx.set.status = 404;
      return { success: false, error: 'task not found' };
    }
    return { success: true, ...(await deps.summarize(taskId)) };
  } catch (err) {
    log.warn({ err, taskId }, '[implementation-summary] read failed');
    ctx.set.status = 500;
    // The raw message can carry local paths, so it stays in the log.
    return { success: false, error: 'failed to read the implementation summary' };
  }
}
