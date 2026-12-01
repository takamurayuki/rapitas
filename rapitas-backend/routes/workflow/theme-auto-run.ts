/**
 * theme-auto-run
 *
 * HTTP routes for per-theme auto-execution control.
 *
 * POST /themes/:id/auto-run  { action: 'start' | 'pause' | 'stop', order?: 'priority' | 'created' }
 *   A 'pause' response additionally carries `stillRunning` / `heldQueueItems` /
 *   `unknown` / `note` — what the pause did NOT stop (see theme-pause-inflight).
 * GET  /themes/:id/auto-run  → ThemeAutoRunState + currentTask (head) + activeTasks (head and companions, task 1552)
 *   + awaitingCi (tasks waiting for CI without holding a slot, task 1570; also while idle)
 */
import { Elysia, t } from 'elysia';
import { prisma } from '../../config';
import { createLogger } from '../../config/logger';
import {
  getOrCreateAutoRun,
  startAutoRun,
  pauseAutoRun,
  stopAutoRun,
  toPublicAutoRunState,
} from '../../services/workflow/auto-run/theme-auto-run-service';
import { ThemeAutoRunScheduler } from '../../services/workflow/auto-run/theme-auto-run-scheduler';
import { describePauseScope } from '../../services/workflow/auto-run/theme-pause-inflight';
import { loadReworkSummary } from '../../services/workflow/auto-run/auto-run-rework-summary';
import { parseCompanions } from '../../services/workflow/auto-run/parallel/companion-json';
import { listAwaitingCi } from '../../services/workflow/awaiting-ci-lookup';
import { readVerifyReviewGate } from '../../services/workflow/verify-review-pending';
import { logCycleEvent } from '../../services/observability';
import { isRestartWaitActive } from '../../services/scheduling/auto-restart-merged-code/restart-wait';
import { HTTP_STATUS } from '../../utils/common/http-status';

// Dynamic import so route tests that never load the scheduler stay unaffected.
async function readPendingUpdateCount(): Promise<number | null> {
  try {
    const mod =
      await import('../../services/scheduling/auto-restart-merged-code/pending-update-count');
    return await mod.getPendingUpdateCount();
  } catch {
    return null;
  }
}
import { isValidEntityId } from '../../utils/common/id-validation';

const log = createLogger('routes:theme-auto-run');

// Task 1688: added only while a review is pending / held. A failed read leaves it
// out rather than failing the whole auto-run state.
async function reviewFields(taskId: number) {
  const verifyReview = await readVerifyReviewGate(taskId).catch(() => null);
  return verifyReview ? { verifyReview } : {};
}

export const themeAutoRunRoutes = new Elysia()

  /**
   * GET /themes/:id/auto-run — return the current auto-run state for a theme.
   */
  .get('/themes/:id/auto-run', async (context) => {
    if (!isValidEntityId((context.params as { id: string }).id)) {
      context.set.status = HTTP_STATUS.BAD_REQUEST;
      return { success: false, error: 'Invalid theme ID' };
    }
    const themeId = Number((context.params as { id: string }).id);

    try {
      const state = await getOrCreateAutoRun(themeId);

      // Enrich with current task info if one is active
      // NOTE: workflowMode and rework are read-only additions for the home
      // progress strip — it draws the task's own phases (lightweight has no
      // plan) and shows send-backs (2026-11-21).
      let currentTask = null;
      if (state.currentTaskId) {
        const task = await prisma.task.findUnique({
          where: { id: state.currentTaskId },
          select: {
            id: true,
            title: true,
            status: true,
            workflowStatus: true,
            workflowMode: true,
          },
        });
        currentTask = task
          ? {
              ...task,
              rework: await loadReworkSummary(state.currentTaskId),
              ...(await reviewFields(task.id)),
            }
          : null;
      }

      // Count remaining eligible tasks for this theme. NOTE: this where clause
      // must stay in lockstep with selectNextTask's candidate query
      // (auto-run-selection.ts) — a prior version omitted `autoRunExcluded`
      // and applied the terminal-workflowStatus exclusion even to
      // status:'todo' rows, so this count over-reported tasks the selector
      // would never actually pick (task #1063). `workflowDisabledGlobally`
      // is intentionally NOT applied here: it pauses selection, not the
      // backlog itself, so remainingCount keeps reporting "tasks waiting",
      // not "tasks runnable right now".
      const remainingCount = await prisma.task.count({
        where: {
          themeId,
          status: { in: ['todo', 'in-progress'] },
          AND: [
            {
              OR: [
                { status: 'todo' },
                { workflowStatus: null },
                { workflowStatus: { notIn: ['completed', 'verify_done'] } },
              ],
            },
            {
              OR: [{ workflowStatus: null }, { workflowStatus: { not: 'awaiting_question' } }],
            },
          ],
          workflowDisabled: false,
          autoRunExcluded: false,
          parentId: null,
        },
      });

      // Task 1552: every running task of the theme, head first. `currentTask`
      // stays the head so existing callers keep working.
      const companionIds = parseCompanions(state.companionTasksJson).map((c) => c.taskId);
      const companionRows = companionIds.length
        ? await prisma.task.findMany({
            where: { id: { in: companionIds } },
            select: { id: true, title: true, status: true, workflowStatus: true },
          })
        : [];
      const activeTasks = [
        ...(currentTask
          ? [
              {
                id: currentTask.id,
                title: currentTask.title,
                role: 'head' as const,
                ...(currentTask.verifyReview ? { verifyReview: currentTask.verifyReview } : {}),
              },
            ]
          : []),
        ...(await Promise.all(
          companionIds.flatMap((id) => {
            const row = companionRows.find((r) => r.id === id);
            if (!row) return [];
            const entry = { id: row.id, title: row.title, role: 'companion' as const };
            return [reviewFields(row.id).then((review) => ({ ...entry, ...review }))];
          }),
        )),
      ];

      // Task 1570: CI waits that hold no slot. An idle theme holds none, so a
      // currentTaskId left over from before must not hide its task.
      const heldIds = new Set(
        state.status === 'idle' ? [] : [state.currentTaskId, ...companionIds],
      );
      const awaitingCi = (await listAwaitingCi(themeId)).filter((e) => !heldIds.has(e.taskId));

      // Auto-run is holding back new work so merged code can activate (task 1562).
      const restartWait = isRestartWaitActive();
      return {
        success: true,
        autoRun: toPublicAutoRunState(state),
        currentTask,
        activeTasks,
        awaitingCi,
        remainingCount,
        restartWait,
        // For 「更新の取り込み待ち N件」; null when the count is unknown.
        pendingUpdateCount: restartWait ? await readPendingUpdateCount() : null,
      };
    } catch (err) {
      log.error({ err, themeId }, '[theme-auto-run] Failed to get state');
      context.set.status = HTTP_STATUS.INTERNAL_SERVER_ERROR;
      return { success: false, error: 'Failed to retrieve auto-run state' };
    }
  })

  /**
   * POST /themes/:id/auto-run — control auto-run (start / pause / stop).
   */
  .post(
    '/themes/:id/auto-run',
    async (context) => {
      if (!isValidEntityId((context.params as { id: string }).id)) {
        context.set.status = HTTP_STATUS.BAD_REQUEST;
        return { success: false, error: 'Invalid theme ID' };
      }
      const themeId = Number((context.params as { id: string }).id);

      const body = context.body as { action?: string; order?: string } | null;
      const action = body?.action;
      const order = (body?.order === 'created' ? 'created' : 'priority') as 'priority' | 'created';

      if (!['start', 'pause', 'stop'].includes(action ?? '')) {
        context.set.status = HTTP_STATUS.BAD_REQUEST;
        return { success: false, error: 'action must be one of: start, pause, stop' };
      }

      // Verify the theme exists and is a development theme
      const theme = await prisma.theme.findUnique({
        where: { id: themeId },
        select: { id: true, isDevelopment: true, workingDirectory: true },
      });
      if (!theme) {
        context.set.status = HTTP_STATUS.NOT_FOUND;
        return { success: false, error: 'Theme not found' };
      }
      if (!theme.isDevelopment || !theme.workingDirectory) {
        context.set.status = HTTP_STATUS.BAD_REQUEST;
        return {
          success: false,
          error: '自動実行は開発モードで作業ディレクトリが設定されたテーマのみ利用できます。',
        };
      }

      const scheduler = ThemeAutoRunScheduler.getInstance();

      try {
        let state;
        // Filled only for 'pause': the response has to say what the pause did
        // NOT stop, because it stops the next selection and nothing else
        // (theme-pause-inflight.ts carries the incidents behind this).
        let pauseScope: Awaited<ReturnType<typeof describePauseScope>> | undefined;
        if (action === 'start') {
          state = await startAutoRun(themeId, order);
          scheduler.start();
          log.info(`[theme-auto-run] Started auto-run for theme ${themeId}`);
          logCycleEvent('theme.started', {
            theme: themeId,
            order,
            msg: 'auto-run started by user',
          });
        } else if (action === 'pause') {
          state = await pauseAutoRun(themeId);
          pauseScope = await describePauseScope(themeId);
          log.info(
            {
              themeId,
              stillRunning: pauseScope.stillRunning.length,
              heldQueueItems: pauseScope.heldQueueItems.length,
            },
            `[theme-auto-run] Paused auto-run for theme ${themeId} — next selection only`,
          );
        } else {
          // stop
          state = await stopAutoRun(themeId);
          // Polling may be dormant after an all-stopped startup. Ensure both
          // finalization and retries run without starting queued agent work.
          scheduler.start(false);
          log.info(`[theme-auto-run] Stop requested for theme ${themeId}`);
          // Kill EVERY in-flight agent in the theme synchronously — not just
          // state.currentTaskId. When the scheduler has more than one execution
          // alive (a re-dispatched task, a split parent's subtask running under a
          // different taskId, or a stale in-progress task), stopping only the
          // current task leaks the others; that is the "取りこぼし" users hit.
          // stopThemeAgents sweeps the theme's tasks + subtasks, aborts their
          // runner loops, kills executions, and releases all locks. Idempotent, so
          // the scheduler's later cleanup pass is harmless.
          const { stopThemeAgents } = await import('../../services/agents/stop-task-agents');
          const stopResult = await stopThemeAgents(themeId, state.currentTaskId ?? null, {
            errorMessage: 'Cancelled by user (auto-run stop)',
          });
          // A cancelled execution alone must not leave the task looking runnable.
          // Propagate failures to the action's HTTP error handler; never report
          // success when the state/audit transaction did not settle.
          const { settleStoppedTasks } = await import('../../services/agents/settle-stopped-tasks');
          await settleStoppedTasks(prisma, stopResult.executionIds);
          log.info(
            { themeId, stoppedCount: stopResult.stoppedCount },
            `[theme-auto-run] Halted ${stopResult.stoppedCount} in-flight agent(s) for theme ${themeId}`,
          );
        }

        return { success: true, autoRun: toPublicAutoRunState(state), ...(pauseScope ?? {}) };
      } catch (err) {
        log.error({ err, themeId, action }, '[theme-auto-run] Action failed');
        context.set.status = HTTP_STATUS.INTERNAL_SERVER_ERROR;
        return { success: false, error: 'Auto-run action failed' };
      }
    },
    {
      params: t.Object({ id: t.String() }),
      body: t.Optional(
        t.Object(
          {
            action: t.Optional(
              t.Union([t.Literal('start'), t.Literal('pause'), t.Literal('stop')]),
            ),
            order: t.Optional(t.Union([t.Literal('priority'), t.Literal('created')])),
          },
          { additionalProperties: false },
        ),
      ),
    },
  );
