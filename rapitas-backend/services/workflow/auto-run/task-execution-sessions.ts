/**
 * task-execution-sessions
 *
 * The where clause that finds a task's AgentExecution rows through the
 * sessionId index. Not responsible for what the callers filter or sort on.
 *
 * NOTE: `session: { config: { taskId } }` becomes a LEFT JOIN that SQLite
 * drives from AgentExecution, so any AgentExecution predicate or ORDER BY next
 * to it scanned the table (~1 s each; up to three per auto-run tick for a task
 * past the wall, 2026-12-07). Resolving the session ids first keeps the read on
 * the index (~2 ms), as readBudgetExecutionFacts already does.
 */
import type { PrismaClient } from '../../../generated/prisma-postgres';

/** Where clause selecting one task's executions. */
export type TaskExecutionFilter =
  | { sessionId: { in: number[] } }
  | { session: { config: { taskId: number } } };

/**
 * The filter for a task's executions, or null when the task has no session
 * (so it has no executions and the caller can skip the read).
 *
 * @param prisma - Prisma client / Prisma クライアント
 * @param taskId - Task whose executions to find / 対象タスク
 * @returns The where clause, or null when the task has no session / 条件（セッションが無ければ null）
 * @throws Propagates a failed config read. / 設定の読み取り失敗は伝播する
 */
export async function taskExecutionFilter(
  prisma: PrismaClient,
  taskId: number,
): Promise<TaskExecutionFilter | null> {
  const configs = (prisma as Partial<PrismaClient>).developerModeConfig;
  // A client without the config model (older test doubles) keeps the relation filter.
  if (!configs) return { session: { config: { taskId } } };
  const config = await configs.findUnique({
    where: { taskId },
    select: { agentSessions: { select: { id: true } } },
  });
  const ids = config?.agentSessions.map((s) => s.id) ?? [];
  return ids.length > 0 ? { sessionId: { in: ids } } : null;
}
