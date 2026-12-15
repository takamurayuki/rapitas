/**
 * auto-resume-newer-execution
 *
 * The one definition of "a newer execution supersedes this one", shared by
 * auto-resume and startup recovery so the two never disagree. Not responsible
 * for what they do with the answer.
 */
import type { PrismaClient } from '../../../generated/prisma-postgres';
import { taskExecutionFilter } from '../../workflow/auto-run/task-execution-sessions';
import { NOT_REVIEW_COST_ROW } from '../review-cost-rows';

const SUCCESSOR_STATUSES = new Set(['running', 'pending', 'waiting_for_input', 'completed']);

/**
 * Whether the task has a later execution that is live or completed.
 *
 * @param prisma - Prisma client / Prisma クライアント
 * @param taskId - Task of the execution / タスクID
 * @param afterId - Execution being judged / 判定する実行ID
 * @returns True when a successor exists / 後続があれば true
 * @throws Propagates a failed read. / 読み取り失敗は伝播する
 */
export async function hasNewerExecution(
  prisma: PrismaClient,
  taskId: number,
  afterId: number,
): Promise<boolean> {
  const ofTask = await taskExecutionFilter(prisma, taskId);
  if (!ofTask) return false;
  // NOTE: The status test runs here, not in the where clause: with it SQLite picked
  // the status index and read every completed row of the table.
  const later = await prisma.agentExecution.findMany({
    where: { ...NOT_REVIEW_COST_ROW, id: { gt: afterId }, ...ofTask },
    select: { status: true },
  });
  return later.some((row) => SUCCESSOR_STATUSES.has(row.status));
}
