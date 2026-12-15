/**
 * execution-session-index
 *
 * Prisma query extension that answers AgentExecution reads filtered through
 * their session (`where: { session: { … } }`) via the sessionId index: the
 * matching AgentSession ids are read first and the relation filter becomes
 * `sessionId: { in: ids }`. Not responsible for any other model or for writes.
 *
 * Why: SQLite drives `session: { config: { taskId } }` from AgentExecution
 * through a LEFT JOIN, so every such read scanned the whole table. The table is
 * ~540 MB (the `command` prompt column, ~85 KB a row, sits before `status`),
 * and the backend read ~260 MB/s of it, 75% kernel time, with ~40 call sites
 * doing this on auto-run ticks (measured 2026-12-07). One chokepoint covers
 * them all, including call sites added later.
 */

/** Reads that take a plain `where`; writes are left alone (a session created mid-call must not be missed). */
const READ_OPERATIONS: ReadonlySet<string> = new Set([
  'findMany',
  'findFirst',
  'findFirstOrThrow',
  'count',
  'aggregate',
  'groupBy',
]);

/** Above this many sessions the IN list costs more than it saves; the original read runs. */
export const MAX_SESSION_IDS = 500;

type Where = Record<string, unknown>;

/** Reads the AgentSession ids matching a filter, at most `take` of them. */
export type SessionIdResolver = (filter: Where, take: number) => Promise<number[]>;

/** Minimal shape of what Prisma hands a `$allOperations` hook. */
interface OperationCall {
  operation: string;
  args: unknown;
  query: (args: unknown) => Promise<unknown>;
  /** Prisma internal; `transaction` is set inside $transaction. */
  __internalParams?: { transaction?: unknown };
}

/** What `$extends` needs, without importing a provider-specific client type. */
export interface ExecutionSessionIndexSpec {
  name: string;
  query: { agentExecution: { $allOperations: (call: OperationCall) => Promise<unknown> } };
}

const isPlainObject = (v: unknown): v is Where =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * The AgentSession filter of a where clause that can be rewritten, or null.
 *
 * Only a top-level `session` filter (plain or `{ is: … }`) next to no
 * `sessionId` key qualifies; `isNot`, null and nested AND/OR/NOT stay as they are.
 *
 * @param where - AgentExecution where clause / AgentExecution の条件
 * @returns The session filter, or null when the clause is left unchanged / セッション条件（書き換えないなら null）
 */
export function sessionFilterOf(where: unknown): Where | null {
  if (!isPlainObject(where) || 'sessionId' in where) return null;
  const session = where.session;
  if (!isPlainObject(session)) return null;
  const keys = Object.keys(session);
  if (keys.length === 0 || keys.includes('isNot')) return null;
  if (keys.includes('is')) {
    return keys.length === 1 && isPlainObject(session.is) ? session.is : null;
  }
  return session;
}

/**
 * Replace the session relation filter with the resolved session ids.
 *
 * @param where - Original where clause / 元の条件
 * @param ids - AgentSession ids matching its session filter / 条件に合うセッション ID
 * @returns The equivalent clause on the sessionId index / sessionId 索引で引ける同値の条件
 */
export function withSessionIds(where: Where, ids: number[]): Where {
  const rest = { ...where };
  delete rest.session;
  return { ...rest, sessionId: { in: ids } };
}

/**
 * Build the extension.
 *
 * Inside a transaction the read runs unchanged: the resolver reads outside it
 * and could miss a session the transaction itself created. A failed resolve
 * also falls back to the original read, so the rewrite can only make a read
 * cheaper, never fail it.
 *
 * @param resolve - Reads matching AgentSession ids / 条件に合うセッション ID の読み出し
 * @returns A Prisma client extension / Prisma クライアント拡張
 */
export function createExecutionSessionIndexExtension(
  resolve: SessionIdResolver,
): ExecutionSessionIndexSpec {
  return {
    name: 'execution-session-index',
    query: {
      agentExecution: {
        async $allOperations({ operation, args, query, __internalParams }: OperationCall) {
          if (!READ_OPERATIONS.has(operation) || __internalParams?.transaction) return query(args);
          const where = isPlainObject(args) ? args.where : undefined;
          const filter = sessionFilterOf(where);
          if (!filter) return query(args);
          let ids: number[];
          try {
            ids = await resolve(filter, MAX_SESSION_IDS + 1);
          } catch {
            return query(args);
          }
          if (ids.length > MAX_SESSION_IDS) return query(args);
          return query({ ...(args as Where), where: withSessionIds(where as Where, ids) });
        },
      },
    },
  };
}
