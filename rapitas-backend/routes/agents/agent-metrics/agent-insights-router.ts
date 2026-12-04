/**
 * Agent Insights Router
 *
 * Elysia sub-router for the analysis endpoints under /agent-metrics (cost
 * optimization, repair convergence, growth ledger, retro KPI, judge eval).
 * Delegates all aggregation to query/service modules. Mounted by router.ts.
 */

import { Elysia } from 'elysia';
import { createLogger } from '../../../config/logger';
import { getCostOptimizationInsights, getRepairConvergenceStats } from './queries';
import { computeGrowthLedgerMetrics } from '../../../services/self-improvement/growth-ledger-metrics';
import { computeRetroKpiMetrics } from '../../../services/self-improvement/retro-kpi-metrics';
import { readJudgeEvalResult } from '../../../services/observability/eval-judge-results';

// NOTE: Same logger name as router.ts — these handlers moved from there unchanged.
const log = createLogger('routes:agent-metrics');

export const agentInsightsRouter = new Elysia()
  /**
   * Cost optimization insights — compares model performance and suggests cost savings.
   */
  .get('/cost-optimization', async () => {
    try {
      const data = await getCostOptimizationInsights();
      return { success: true, data };
    } catch (error) {
      log.error({ err: error }, 'Error generating cost optimization insights');
      return { error: 'Failed to generate cost optimization insights' };
    }
  })

  /**
   * Verify-repair loop convergence: how often the self-repair bounce
   * (verify -> implement -> verify) eventually converges vs leaves a task
   * blocked, and how many iterations convergence takes.
   */
  .get('/repair-convergence', async () => {
    try {
      const data = await getRepairConvergenceStats();
      return { success: true, data };
    } catch (error) {
      log.error({ err: error }, 'Error computing repair convergence stats');
      return { error: 'Failed to compute repair convergence stats' };
    }
  })

  /**
   * Weekly self-growth ledger for the /agents/growth dashboard: autonomous
   * completion rate, critic first-pass rate, repair efficiency, defect
   * recurrence rate and KB validated ratio, bucketed into rolling windows.
   */
  .get('/growth-ledger', async ({ query }) => {
    try {
      const windowDays = Math.min(30, Math.max(1, parseInt(query.windowDays as string) || 7));
      const windowCount = Math.min(26, Math.max(1, parseInt(query.windowCount as string) || 12));
      const data = await computeGrowthLedgerMetrics({ windowDays, windowCount });
      return { success: true, data };
    } catch (error) {
      log.error({ err: error }, 'Error computing growth ledger metrics');
      return { error: 'Failed to compute growth ledger metrics' };
    }
  })

  /**
   * Weekly self-improvement KPI ledger (task #774): repair rate, auto-merge
   * outcome counts, no-change confirmations, non-convergence count and
   * lead-time median from WorkflowTransition. Machine-readable so loop_review
   * can consume it. Defaults follow the supervisor baseline: 7-day windows, 8 weeks.
   */
  .get('/retro-kpi', async ({ query }) => {
    try {
      const windowDays = Math.min(30, Math.max(1, parseInt(query.windowDays as string) || 7));
      const windowCount = Math.min(26, Math.max(1, parseInt(query.windowCount as string) || 8));
      const data = await computeRetroKpiMetrics({ windowDays, windowCount });
      return { success: true, data };
    } catch (error) {
      log.error({ err: error }, 'Error computing retro kpi metrics');
      return { error: 'Failed to compute retro kpi metrics' };
    }
  })

  /**
   * Latest adversarial-judge accuracy eval snapshot (scripts/eval-judge.ts,
   * opt-in RAPITAS_EVAL_JUDGE=1). `data` is null when the eval has never run.
   */
  .get('/judge-eval', ({ set }) => {
    try {
      const data = readJudgeEvalResult();
      return { success: true, data };
    } catch (error) {
      log.error({ err: error }, 'Error reading judge eval result');
      set.status = 500;
      return { success: false, data: null };
    }
  });
