/**
 * Supervision Router
 *
 * Route definitions for /agents/supervision. Thin layer — delegates to
 * supervision-handlers.ts.
 */
import { Elysia } from 'elysia';
import {
  handleExternalHeartbeat,
  handleGetAcceptanceStatus,
  handleListGaps,
  handleListInterventions,
  handleRecordIntervention,
} from './supervision-handlers';
import {
  handleGetBounceWeekly,
  handleRebuildBounceWeekly,
} from './supervision-bounce-weekly-handler';
import { handleGetUsage } from './supervision-usage-handler';
import { handleGetAppMetrics } from './supervision-app-metrics-handler';

export const supervisionRouter = new Elysia({ prefix: '/agents/supervision' })
  .get('/acceptance-status', (ctx) => handleGetAcceptanceStatus(ctx))
  .get('/interventions', (ctx) => handleListInterventions(ctx))
  .get('/gaps', (ctx) => handleListGaps(ctx))
  .get('/usage', (ctx) => handleGetUsage(ctx))
  .get('/app-metrics', (ctx) => handleGetAppMetrics(ctx))
  .get('/bounce-weekly', (ctx) => handleGetBounceWeekly(ctx))
  .post('/bounce-weekly', (ctx) => handleRebuildBounceWeekly(ctx))
  .post('/interventions', (ctx) => handleRecordIntervention(ctx))
  .post('/heartbeat', (ctx) => handleExternalHeartbeat(ctx));
