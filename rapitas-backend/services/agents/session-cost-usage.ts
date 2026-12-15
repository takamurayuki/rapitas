/**
 * session-cost-usage
 *
 * Reads the usage rows a session's cost/token totals depend on and derives the
 * totals from them, turning a failed or malformed read into one explained error.
 * Not responsible for writing totals, retrying or logging (session-cost-totals.ts).
 */
import { attributeIncrementalCosts } from './execution-cost-attribution';

/** One execution row as the recompute reads it. */
export interface SessionCostRow {
  id?: number;
  sessionId?: number;
  costUsd: unknown;
  tokensUsed: number | null;
  claudeSessionId: string | null;
  startedAt: Date | null;
}

const ROW_SELECT = {
  id: true,
  sessionId: true,
  costUsd: true,
  tokensUsed: true,
  claudeSessionId: true,
  startedAt: true,
} as const;

/** The Prisma delegates this needs (structural, so tests can pass fakes). */
export interface SessionTotalsDb {
  agentExecution: {
    findMany(args: {
      where: { sessionId: number } | { claudeSessionId: { in: string[] } };
      select: typeof ROW_SELECT;
    }): Promise<SessionCostRow[]>;
  };
  agentAction: {
    findMany(args: {
      where: { sessionId: number };
      select: { tokensUsed: true };
    }): Promise<Array<{ tokensUsed: number | null }>>;
  };
  agentSession: {
    updateMany(args: {
      where: { id: number };
      data: { totalCostUsd: number; totalTokensUsed: number };
    }): Promise<{ count: number }>;
    update(args: {
      where: { id: number };
      data: { totalLlmCallCount?: { increment: number }; lastActivityAt: Date };
    }): Promise<unknown>;
  };
}

/** A session's attributed cost and token totals. */
export interface SessionTotals {
  totalCostUsd: number;
  totalTokensUsed: number;
}

type UsageRead =
  | 'agentExecution.findMany(own)'
  | 'agentExecution.findMany(chain)'
  | 'agentAction.findMany';

/** A usage read that rejected or did not return an array; row contents are never included. */
export class SessionUsageReadError extends Error {
  override readonly cause?: unknown;
  /** The original error's code (e.g. Prisma's P2028), which its message may not carry. */
  readonly code?: string;

  constructor(
    readonly sessionId: number,
    readonly read: UsageRead,
    detail: string,
    cause?: unknown,
  ) {
    super(`[session-cost] usage read failed: session=${sessionId} read=${read}: ${detail}`);
    this.name = 'SessionUsageReadError';
    this.cause = cause;
    const code = (cause as { code?: unknown } | null | undefined)?.code;
    if (typeof code === 'string') this.code = code;
  }
}

async function readRows<T>(
  sessionId: number,
  read: UsageRead,
  query: () => Promise<T[]>,
): Promise<T[]> {
  let result: unknown;
  try {
    result = await query();
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new SessionUsageReadError(sessionId, read, detail, err);
  }
  // NOTE: Never substitute [] here — that would overwrite the stored totals
  // with zero or a partial sum.
  if (!Array.isArray(result)) {
    const got = result === null ? 'null' : typeof result;
    throw new SessionUsageReadError(sessionId, read, `expected an array, got ${got}`);
  }
  return result as T[];
}

/**
 * Pure: session totals implied by execution rows (+ non-execution tokens).
 *
 * @param rows - Execution rows; may include other sessions' rows of the same CLI chains / 実行行（同じCLIセッションの他セッション行を含みうる）
 * @param opts.sessionId - Only rows of this session are charged; others only give the chain's starting point / 計上対象のセッション
 * @param opts.extraTokens - Tokens recorded outside AgentExecution / 実行行以外のトークン
 * @returns Attributed cost and token totals / 増分で合算した費用とトークン
 */
export function sessionTotalsFromRows(
  rows: ReadonlyArray<SessionCostRow>,
  opts: { sessionId?: number; extraTokens?: number } = {},
): SessionTotals {
  const charged = (r: SessionCostRow) => opts.sessionId == null || r.sessionId === opts.sessionId;
  const costInc = attributeIncrementalCosts(rows);
  // tokensUsed is cumulative per CLI session exactly like costUsd (#1302), so
  // the same increment walk applies.
  const tokenInc = attributeIncrementalCosts(
    rows.map((r) => ({
      costUsd: r.tokensUsed ?? 0,
      claudeSessionId: r.claudeSessionId,
      startedAt: r.startedAt,
    })),
  );
  let cost = 0;
  let tokens = opts.extraTokens ?? 0;
  rows.forEach((r, i) => {
    if (!charged(r)) return;
    cost += costInc[i];
    tokens += tokenInc[i];
  });
  return { totalCostUsd: Math.round(cost * 1e6) / 1e6, totalTokensUsed: Math.round(tokens) };
}

/**
 * Read everything the session's totals depend on: its own rows, every row of
 * the CLI chains they belong to (any AgentSession), and its action tokens.
 */
async function readUsage(
  db: SessionTotalsDb,
  sessionId: number,
): Promise<{ rows: SessionCostRow[]; extraTokens: number }> {
  const own = await readRows(sessionId, 'agentExecution.findMany(own)', () =>
    db.agentExecution.findMany({ where: { sessionId }, select: ROW_SELECT }),
  );
  const chainIds = [...new Set(own.map((r) => r.claudeSessionId).filter((c): c is string => !!c))];
  const chained =
    chainIds.length > 0
      ? await readRows(sessionId, 'agentExecution.findMany(chain)', () =>
          db.agentExecution.findMany({
            where: { claudeSessionId: { in: chainIds } },
            select: ROW_SELECT,
          }),
        )
      : [];
  const byId = new Map<number | string, SessionCostRow>();
  // Own rows are charged by construction (tagged even if a reader omits the column).
  own.forEach((r, i) => byId.set(r.id ?? `own-${i}`, { ...r, sessionId }));
  for (const r of chained) if (r.id != null && !byId.has(r.id)) byId.set(r.id, r);
  const actions = await readRows(sessionId, 'agentAction.findMany', () =>
    db.agentAction.findMany({ where: { sessionId }, select: { tokensUsed: true } }),
  );
  const extraTokens = actions.reduce((a, b) => a + (b.tokensUsed ?? 0), 0);
  return { rows: [...byId.values()], extraTokens };
}

/**
 * Totals the session's CURRENT usage rows imply (read only; nothing written).
 *
 * @param db - Prisma client (or a structural fake) / Prisma クライアント
 * @param sessionId - Session to read / 対象セッション
 * @returns Attributed cost and token totals / 利用行から求めた費用とトークン
 * @throws {SessionUsageReadError} When a usage read rejects or returns a non-array / 利用行の読み取りが失敗、または配列でない場合
 */
export async function readTotals(db: SessionTotalsDb, sessionId: number): Promise<SessionTotals> {
  const { rows, extraTokens } = await readUsage(db, sessionId);
  return sessionTotalsFromRows(rows, { sessionId, extraTokens });
}
