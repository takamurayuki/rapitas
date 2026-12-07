/**
 * role-executions-read
 *
 * Reads the executions of one workflow role for success-rate evaluation. Not
 * responsible for scoring them.
 */
import type { PrismaClient } from '../../generated/prisma-postgres';
import { taskExecutionFilter } from '../workflow/auto-run/task-execution-sessions';

/**
 * The role's executions since `since`, with each row's task id.
 *
 * @param prisma - Prisma client / Prisma クライアント
 * @param role - Workflow role / ロール
 * @param since - Window start / 集計開始時刻
 * @param scopeTaskIds - Limits the post-approval measurement to a candidate's staged
 *   tasks (prompt-comparison / stagedTaskIds); undefined means the whole role / 対象タスク
 * @returns Status and task id per execution / 実行ごとの状態とタスク
 * @throws Propagates a failed read. / 読み取り失敗は伝播する
 */
export async function readRoleExecutions(
  prisma: PrismaClient,
  role: string,
  since: Date,
  scopeTaskIds?: number[],
) {
  const mode = `workflow-${role}`;
  const scope = scopeTaskIds
    ? await taskExecutionFilter(prisma, scopeTaskIds, { mode })
    : { session: { mode } };
  if (!scope) return [];
  // NOTE: status で DB 側を絞らない — 除外理由（未終端/取消/未知）ごとの件数を
  // 出すには、除外された行そのものを数える必要があるため。
  return prisma.agentExecution.findMany({
    where: { createdAt: { gte: since }, ...scope },
    select: { status: true, session: { select: { config: { select: { taskId: true } } } } },
  });
}
