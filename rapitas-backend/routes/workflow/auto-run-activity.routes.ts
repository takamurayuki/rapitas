/**
 * auto-run-activity routes
 *
 * GET /workflow/auto-run-activity — one read-only snapshot of running theme
 * auto-runs and live agent executions, read by the desktop shell before its
 * dev-build Quit stops the stack. Not responsible for deciding anything: the
 * caller treats a null or degraded value as "unknown".
 */
import { Elysia } from 'elysia';
import { prisma } from '../../config';
import { createLogger } from '../../config/logger';
import { getActiveExecutionDiagnostics } from '../../services/agents/resumable-execution/current-active-task-ids';

const log = createLogger('routes:auto-run-activity');

const autoRunActivityRoutes = new Elysia({ prefix: '/workflow' }).get(
  '/auto-run-activity',
  async () => {
    // NOTE: A failed read stays null (never 0), and each is caught separately.
    // The per-theme GET is not reused because it creates missing rows.
    let runningAutoRuns: number | null = null;
    try {
      runningAutoRuns = await prisma.themeAutoRun.count({ where: { status: 'running' } });
    } catch (err) {
      log.warn({ err }, '[auto-run-activity] Failed to count running auto-runs');
    }

    let activeExecutions: number | null = null;
    try {
      // NOTE: Not getCurrentActiveExecutionIds: it answers [] when the worker is
      // not ready or IPC fails. This one counts the same union and throws.
      activeExecutions = (await getActiveExecutionDiagnostics()).entries.length;
    } catch (err) {
      log.warn({ err }, '[auto-run-activity] Failed to read live executions');
    }

    return {
      runningAutoRuns,
      activeExecutions,
      activeExecutionsDegraded: activeExecutions === null,
    };
  },
);

export default autoRunActivityRoutes;
