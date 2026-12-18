/**
 * auto-run-lifecycle
 *
 * Theme lifecycle handling for the auto-run scheduler: stopping/paused
 * theme processing, in-flight execution teardown, and SSE broadcast. Extracted
 * verbatim from ThemeAutoRunScheduler (task 628) as prisma-injected free
 * functions; the scheduler class delegates to these. Not responsible for the
 * running-theme advance logic (see auto-run-advance-active / -select), nor for
 * idle themes and the idle-stop timer (see auto-run-idle-themes).
 */
import type { PrismaClient } from '../../../generated/prisma-postgres';
import { createLogger } from '../../../config/logger';
import { resolveTaskWorkingDirectory } from '../../task/task-resolver';
import { AgentWorkerManager } from '../../agents/agent-worker-manager';
import { realtimeService } from '../../communication/realtime-service';
import { logCycleEvent } from '../../observability';
import { getThemeActiveQueueItems, hasItemAwaitingApproval } from './auto-run-selection';
import { isTaskPlanApproved, syncQueueAfterPlanApproval } from '../plan-approval-queue-sync';
import {
  decideApprovalPauseRelease,
  releaseApprovalPause,
  resolveApprovalPauseFacts,
} from './approval-pause-release';
import { clearCompanions } from './parallel/theme-active-set-cleanup';
import { advancePausedCompanions } from './parallel/companion-entry';
import {
  resumeAutoRun,
  finalizeStop,
  isAutoResumablePauseStatus,
  type ThemeAutoRunState,
} from './theme-auto-run-service';

const log = createLogger('theme-auto-run-scheduler');

/**
 * Handle themes in 'stopping' status: cancel queue items and stop the agent.
 *
 * @param prisma - Prisma client / Prismaクライアント
 * @param stopping - Themes currently in 'stopping' status / 停止中テーマ一覧
 */
export async function processStoppingThemesImpl(
  prisma: PrismaClient,
  stopping: ThemeAutoRunState[],
): Promise<void> {
  for (const state of stopping) {
    try {
      // Stopping execution is not authorization to discard shared workspace edits.
      await stopThemeExecutionImpl(prisma, state.themeId, state.currentTaskId, {
        preserveChanges: true,
      });
      await finalizeStop(state.themeId);
      // Task 1552: the user's stop stops every task, companions included.
      await clearCompanions(prisma, state.themeId);
      broadcastAutoRunUpdateImpl(state.themeId);
      log.info(`[ThemeAutoRunScheduler] Theme ${state.themeId} stopped`);
      logCycleEvent('theme.stopped', {
        theme: state.themeId,
        task: state.currentTaskId ?? undefined,
        msg: 'auto-run stopped by user',
      });
    } catch (err) {
      log.error({ err }, `[ThemeAutoRunScheduler] Error stopping theme ${state.themeId}`);
    }
  }
}

/**
 * For paused themes, check whether approval was granted and auto-resume.
 * Only themes paused for approval (status='paused_approval') are eligible —
 * an explicit user pause or the reason-unknown legacy pause must never be
 * silently overridden by this polling safety net (task 883).
 *
 * @param prisma - Prisma client / Prismaクライアント
 * @param paused - Themes currently in a paused status / 一時停止中テーマ一覧
 */
export async function processPausedThemesImpl(
  prisma: PrismaClient,
  paused: ThemeAutoRunState[],
): Promise<void> {
  for (const state of paused) {
    // Task 1552: a head waiting for approval must not freeze its companions;
    // a user pause still freezes every task of the theme.
    if (isAutoResumablePauseStatus(state.status)) await advancePausedCompanions(prisma, state);
    if (!state.currentTaskId) continue;
    if (!isAutoResumablePauseStatus(state.status)) continue;
    try {
      // If the queue item is no longer 'waiting_approval' (e.g. user approved in UI)
      // AND the ThemeAutoRun was not already resumed by onPlanApproved(), resume now.
      // Plan already approved (auto-approve never touched the item, or an agent
      // is in flight so the item cannot be rewritten): release what is safe and
      // resume — a lingering waiting_approval item must not hold the theme.
      if (await isTaskPlanApproved(state.currentTaskId, prisma)) {
        await syncQueueAfterPlanApproval(state.currentTaskId, prisma);
        await resumeAutoRun(state.themeId);
        broadcastAutoRunUpdateImpl(state.themeId);
        log.info(
          `[ThemeAutoRunScheduler] Theme ${state.themeId} auto-resumed (approved plan, stale approval wait)`,
        );
        continue;
      }
      // Neither exit below can ever fire for a plan no automatic path may
      // approve (a human-only forbidden change, or a task the operator pulled
      // out of selection): the item stays waiting_approval and the plan stays
      // plan_created, so the theme would hold its only slot forever. See
      // approval-pause-release for the measurement.
      const facts = await resolveApprovalPauseFacts(state.currentTaskId, state.status, prisma);
      const release = decideApprovalPauseRelease(facts);
      if (release) {
        if (await releaseApprovalPause(state.themeId, state.currentTaskId, release, prisma)) {
          broadcastAutoRunUpdateImpl(state.themeId);
          continue;
        }
      }

      const queueItems = await getThemeActiveQueueItems(prisma, state.themeId);
      const stillWaiting = hasItemAwaitingApproval(queueItems);

      // If queue item is gone (completed during pause) or re-queued after approval
      if (!stillWaiting) {
        const taskItem = await prisma.workflowQueueItem.findFirst({
          where: { taskId: state.currentTaskId, status: 'queued' },
        });
        if (taskItem) {
          // Plan was approved, item is back in queue — resume the theme
          await resumeAutoRun(state.themeId);
          broadcastAutoRunUpdateImpl(state.themeId);
          log.info(
            `[ThemeAutoRunScheduler] Theme ${state.themeId} auto-resumed (plan approved detected)`,
          );
        }
      }
    } catch (err) {
      log.error({ err }, `[ThemeAutoRunScheduler] Error processing paused theme ${state.themeId}`);
    }
  }
}

/**
 * Stop a theme's current execution: cancel queue items and kill the in-flight agent.
 *
 * @param prisma - Prisma client / Prismaクライアント
 * @param themeId - Theme to stop / 停止するテーマID
 * @param currentTaskId - Currently tracked task ID / 現在のタスクID
 * @param options.preserveChanges - Keep filesystem changes on automatic timeout for diagnosis/retry.
 */
export async function stopThemeExecutionImpl(
  prisma: PrismaClient,
  themeId: number,
  currentTaskId: number | null,
  options: { preserveChanges?: boolean } = {},
): Promise<void> {
  const { preserveChanges = false } = options;
  // Cancel all auto-run queue items for this theme
  await prisma.workflowQueueItem.updateMany({
    where: {
      themeId,
      status: { in: ['queued', 'running', 'waiting_approval'] },
    },
    data: { status: 'cancelled', completedAt: new Date(), errorMessage: 'Auto-run stopped' },
  });

  const { stopThemeAgents } = await import('../../agents/stop-task-agents');
  const stopped = await stopThemeAgents(themeId, currentTaskId, {
    errorMessage: 'Auto-run stopped',
  });
  const { settleStoppedTasks } = await import('../../agents/settle-stopped-tasks');
  await settleStoppedTasks(prisma, stopped.executionIds);
  // Task 1552: every agent of the theme was stopped above, companions included.
  await clearCompanions(prisma, themeId);
  if (!currentTaskId) return;

  // Stop the agent execution(s) if any are running
  try {
    const task = await resolveTaskWorkingDirectory(currentTaskId);
    const workDir = task?.workingDirectory ?? task?.theme?.workingDirectory;

    // Kill ALL in-flight agents across the theme — the current task, its
    // subtasks, and any other theme task with a live execution (not just the
    // first found) — and release their locks. A split parent's subtask runs
    // under a different taskId, so a current-task-only stop would orphan it.

    // Revert any uncommitted changes
    if (workDir && !preserveChanges) {
      // NOTE: getInstance() replaces the former scheduler field — same singleton (task 628).
      await AgentWorkerManager.getInstance()
        .revertChanges(workDir)
        .catch((err) => {
          log.warn(
            { err },
            `[ThemeAutoRunScheduler] Failed to revert changes for theme ${themeId}`,
          );
        });
    }

    // Task state was settled atomically from cancelled execution IDs above.
    // Never reset currentTaskId blindly: it may have completed or started a newer run.
  } catch (err) {
    log.error(
      { err },
      `[ThemeAutoRunScheduler] Error stopping execution for task ${currentTaskId}`,
    );
  }
}

/**
 * Broadcast SSE update for a theme's auto-run state change.
 *
 * @param themeId - Theme whose state changed / 状態が変わったテーマID
 */
export function broadcastAutoRunUpdateImpl(themeId: number): void {
  try {
    realtimeService.broadcast('orchestra', 'auto_run_update', {
      themeId,
      timestamp: new Date().toISOString(),
    });
  } catch {
    // SSE unavailable — non-fatal
  }
}
