/**
 * Execution Usage Router
 *
 * Elysia sub-router for GET /agent-metrics/execution-usage. Validates the query
 * string and delegates to the execution-usage query. Mounted by router.ts.
 */

import { Elysia } from 'elysia';
import { createLogger } from '../../../config/logger';
import { getTurnProfileStore } from '../../../services/workflow/execution-turn-profile';
import { getExecutionUsage, type ExecutionUsageParams } from './queries/execution-usage';

const log = createLogger('routes:agent-metrics:execution-usage');

const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 200;
// Ids are 32-bit in the schema; a larger value makes Prisma throw (500).
const MAX_ID = 2147483647;

// A time zone is mandatory: without one the instant depends on the server.
const ISO_DATE_TIME =
  /^(\d{4}-\d{2}-\d{2})T([01]\d|2[0-3]):[0-5]\d(:[0-5]\d(\.\d{3})?)?(Z|[+-]([01]\d|2[0-3]):[0-5]\d)$/;

function parseDateTime(value: unknown): Date | null {
  const match = typeof value === 'string' ? ISO_DATE_TIME.exec(value) : null;
  if (!match) return null;
  // `Date` rolls 02-30 over to March, which would silently change the window.
  const day = new Date(`${match[1]}T00:00:00Z`);
  if (Number.isNaN(day.getTime()) || !day.toISOString().startsWith(match[1])) return null;
  return new Date(match[0]);
}

function parseDigits(value: unknown, fallback: number): number | null {
  if (value === undefined) return fallback;
  return typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : null;
}

/** Returns the parameters, or the name of the first invalid one. */
function parseParams(query: Record<string, unknown>): ExecutionUsageParams | string {
  const from = parseDateTime(query.from);
  if (!from) return 'from';
  const to = parseDateTime(query.to);
  if (!to) return 'to';
  if (from > to) return 'from';
  const afterId = parseDigits(query.afterId, 0);
  if (afterId === null || afterId > MAX_ID) return 'afterId';
  const limit = parseDigits(query.limit, DEFAULT_LIMIT);
  if (limit === null || limit < 1) return 'limit';
  return { from, to, afterId, limit: Math.min(limit, MAX_LIMIT) };
}

/**
 * Build the router.
 *
 * @param getStore - Tool-call record store provider (tests pass a temp one) / 記録の取得元
 * @returns Router serving GET /execution-usage / ルーター
 */
export function createExecutionUsageRouter(getStore = getTurnProfileStore) {
  return new Elysia({ prefix: '/execution-usage' }).get('/', async ({ query, set }) => {
    const params = parseParams(query);
    if (typeof params === 'string') {
      set.status = 400;
      return { success: false, error: `Invalid ${params}` };
    }
    try {
      return { success: true, ...(await getExecutionUsage(params, getStore())) };
    } catch (error) {
      log.error({ err: error }, 'Error fetching execution usage');
      set.status = 500;
      return { success: false, error: 'Failed to fetch execution usage' };
    }
  });
}

export const executionUsageRouter = createExecutionUsageRouter();
