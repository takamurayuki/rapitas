/**
 * verifier-latest-run
 *
 * Reads the newest review-role run of a task for the eligibility gate. Not
 * responsible for judging it.
 */
import { NOT_REVIEW_COST_ROW } from '../agents/review-cost-rows';
import { taskExecutionFilter } from './auto-run/task-execution-sessions';
import { REVIEW_ROLES } from './review-floor';

/**
 * The newest verifier-role execution of the task.
 *
 * @param taskId - Task whose verify.md is being completed / タスクID
 * @returns Model, status and session mode, or null when no such run / 無ければ null
 * @throws Propagates a failed read: the gate must stop, not pass. / 読み取り失敗は伝播する
 */
export async function readLatestReviewRun(taskId: number) {
  // Lazy: many test files load a partial database mock.
  const { prisma } = await import('../../config/database');
  // NOTE: The mode is applied while reading the session ids, so no join remains.
  const ofTask = await taskExecutionFilter(prisma, taskId, {
    mode: { in: [...REVIEW_ROLES].map((r) => `workflow-${r}`) },
  });
  if (!ofTask) return null;
  return prisma.agentExecution.findFirst({
    where: { ...NOT_REVIEW_COST_ROW, ...ofTask },
    orderBy: { createdAt: 'desc' },
    select: { modelName: true, status: true, session: { select: { mode: true } } },
  });
}
