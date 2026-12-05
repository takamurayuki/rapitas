/**
 * Supervision Usage Handler
 *
 * GET /agents/supervision/usage — last 7 days of execution usage by role x
 * model x provider. Read-only; the aggregation lives in services/reporting.
 */
import { createLogger } from '../../../config/logger';
import { collectUsageReport } from '../../../services/reporting/usage-by-role';

const log = createLogger('routes:supervision-usage');

type Ctx = { set: { status?: number | string } };

/**
 * Handle GET /agents/supervision/usage.
 *
 * @param ctx - Elysia context / コンテキスト
 * @returns Usage report, or an error body with status 500 / 使用量レポート
 */
export async function handleGetUsage(ctx: Ctx) {
  try {
    return await collectUsageReport(new Date());
  } catch (err) {
    log.error({ err }, '[supervision-usage] Failed to aggregate usage');
    ctx.set.status = 500;
    return { error: 'Failed to aggregate usage' };
  }
}
