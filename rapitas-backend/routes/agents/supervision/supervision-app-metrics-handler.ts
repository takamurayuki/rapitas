/**
 * Supervision App Metrics Handler
 *
 * GET /agents/supervision/app-metrics?weeks=N. Input check only; the counting
 * lives in services/supervision/app-metrics.
 */
import { prisma } from '../../../config/database';
import { createLogger } from '../../../config/logger';
import { computeAppMetrics } from '../../../services/supervision/app-metrics';
import { readLatestKnowledgeReuseEval } from '../../../services/supervision/knowledge-reuse-comparison';

const log = createLogger('routes:supervision-app-metrics');

const DEFAULT_WEEKS = 8;
const MAX_WEEKS = 12;

type Ctx = { set: { status?: number | string }; query?: unknown };

/** The number of weeks, or null unless it is a plain integer from 1 to 12. */
function parseWeeks(value: unknown): number | null {
  if (value === undefined) return DEFAULT_WEEKS;
  // Digits only, so forms such as 5e2 or 0x10 are not read as numbers.
  if (typeof value !== 'string' || !/^\d+$/.test(value)) return null;
  const weeks = Number(value);
  return weeks >= 1 && weeks <= MAX_WEEKS ? weeks : null;
}

/**
 * Handle GET /agents/supervision/app-metrics.
 *
 * @param ctx - Elysia context / コンテキスト
 * @returns Weekly metrics; 400 for a bad range, 500 when a read fails / 週次の指標
 */
export async function handleGetAppMetrics(ctx: Ctx) {
  const weeks = parseWeeks((ctx.query as { weeks?: unknown } | undefined)?.weeks);
  if (weeks === null) {
    ctx.set.status = 400;
    return { error: `weeks must be an integer from 1 to ${MAX_WEEKS}` };
  }
  try {
    return await computeAppMetrics({
      db: prisma,
      readKnowledge: readLatestKnowledgeReuseEval,
      now: new Date(),
      weeks,
    });
  } catch (err) {
    log.error({ err }, '[app-metrics] Failed to read the metrics');
    ctx.set.status = 500;
    return { error: 'Failed to read the app metrics' };
  }
}
