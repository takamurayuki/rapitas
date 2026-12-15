/**
 * task-execution-sessions
 *
 * The where clause that finds the AgentExecution rows of one or more tasks
 * through the sessionId index. Not responsible for what the callers filter or
 * sort on.
 *
 * NOTE: `session: { config: { taskId } }` becomes a LEFT JOIN that SQLite
 * drives from AgentExecution, so any AgentExecution predicate or ORDER BY next
 * to it scanned the table (~1 s each; up to three per auto-run tick for a task
 * past the wall, 2026-12-07). Resolving the session ids first keeps the read on
 * the index (~2 ms), as readBudgetExecutionFacts already does.
 * NOTE: Past ~999 ids Prisma splits one `in` list into several statements, which
 * ignores `take` and panics on an unselected order column (6.19, SQLite). Long
 * lists are therefore sent as OR-ed chunks, which stay one indexed statement.
 * NOTE: A `status = 'completed'` predicate left next to the returned filter
 * still makes SQLite pick the status index; apply it in code instead.
 */
import type { PrismaClient } from '../../../generated/prisma-postgres';

/** A condition on `AgentSession.mode`. */
export type SessionMode = string | { in: string[] };

/** Where clause selecting the executions of the requested task(s). */
export type TaskExecutionFilter =
  | { sessionId: { in: number[] } }
  | { AND: [{ OR: Array<{ sessionId: { in: number[] } }> }] }
  | { session: { mode?: SessionMode; config: { taskId: number | { in: number[] } } } };

/** Ids per `in` list: below the size at which Prisma splits the statement. */
export const SESSION_ID_CHUNK = 900;

function bySessionIds(ids: number[]): TaskExecutionFilter {
  if (ids.length <= SESSION_ID_CHUNK) return { sessionId: { in: ids } };
  const chunks = [];
  for (let i = 0; i < ids.length; i += SESSION_ID_CHUNK) {
    chunks.push({ sessionId: { in: ids.slice(i, i + SESSION_ID_CHUNK) } });
  }
  return { AND: [{ OR: chunks }] };
}

/**
 * The filter for the executions of the task(s), or null when no session matches
 * (so there are no executions and the caller can skip the read).
 *
 * @param client - Prisma or transaction client / Prisma または tx クライアント
 * @param taskId - Task, or tasks, whose executions to find / 対象タスク（複数可）
 * @param options.mode - Restrict to sessions of this mode / セッションの mode で絞る
 * @returns The where clause, or null when no session matches / 条件（該当セッションが無ければ null）
 * @throws Propagates a failed config read. / 設定の読み取り失敗は伝播する
 */
export async function taskExecutionFilter(
  client: object,
  taskId: number | readonly number[],
  options: { mode?: SessionMode } = {},
): Promise<TaskExecutionFilter | null> {
  // Array test, not typeof: an out-of-contract id (null/undefined) must not throw here.
  const many = Array.isArray(taskId);
  const scope = many ? { in: [...(taskId as readonly number[])] } : (taskId as number);
  if (many && (taskId as readonly number[]).length === 0) return null;
  const { mode } = options;
  const configs = (client as Partial<PrismaClient>).developerModeConfig;
  // A client without the config model (older test doubles) keeps the relation filter.
  if (!configs) return { session: { ...(mode ? { mode } : {}), config: { taskId: scope } } };
  const select = { agentSessions: { ...(mode ? { where: { mode } } : {}), select: { id: true } } };
  const rows = many
    ? await configs.findMany({ where: { taskId: scope }, select })
    : [await configs.findUnique({ where: { taskId: taskId as number }, select })];
  const ids = rows.flatMap((config) => config?.agentSessions.map((s) => s.id) ?? []);
  return ids.length > 0 ? bySessionIds(ids) : null;
}
