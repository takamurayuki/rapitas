/**
 * AutoRestartMergedCodeScheduler
 *
 * Detects commits merged to origin/<primary branch> that this process is not
 * running yet (merged-but-inactive code) and, when the system is idle and the
 * autoRestartOnMergedCode toggle is on, fast-forwards the checkout and
 * triggers the shared shutdown sequence (exit 75 → dev.js relaunch).
 * Deliberately independent from dev-restart-on-dry (different comparison base
 * and trigger); not responsible for selecting or creating tasks.
 */
import { createLogger } from '../../../config/logger';
import { getAgentSystemSnapshot } from '../../../routes/agents/system/agent-system-router';
import { hasRestartSupervisor, RESTART_SUPERVISOR_ENV } from './restart-supervisor';
import { runBoundaryRestart, type BoundaryRestartContext } from './boundary/boundary-restart';
import { runPollerCycle } from './boundary/poller-restart';
import { resolveIntervalMs } from './boundary/restart-timing-config';
import type { SchedulerRunState } from './boundary/boundary.types';
import { captureStartupCommit } from './git-io';
import { readRestartSnapshot } from './restart-snapshot';
import { readLatestAutoRestartAt } from './settings-store';
import { tickRestartWait } from './restart-wait';

const logger = createLogger('auto-restart-merged-code-scheduler');

export class AutoRestartMergedCodeScheduler {
  private intervalId: NodeJS.Timeout | null = null;
  private isRunning = false;
  private startupCommit: string | null = null;

  /**
   * Start the periodic merged-code check. No-op outside the dev orchestrator
   * (dev.js relaunches on exit 75; nothing else does, so exiting elsewhere
   * would orphan the backend — same guard as dev-restart-on-dry).
   *
   * @param intervalMs - Check interval in milliseconds (defaults to env / 15 min) / チェック間隔（ミリ秒）
   */
  async start(intervalMs?: number): Promise<void> {
    if (this.isRunning) {
      logger.warn('[AutoRestartMergedCode] Already running, ignoring start request');
      return;
    }
    // NOTE: warn, not debug — the log file keeps level 40+, so this refusal was
    // invisible and hours of it read as silence (#1132).
    if (!hasRestartSupervisor()) {
      logger.warn(
        `[AutoRestartMergedCode] Self-deploy scheduler not started: nothing is known to relaunch this process after exit 75 (TAURI_BUILD and ${RESTART_SUPERVISOR_ENV} are unset). Merged code will not be activated automatically; set ${RESTART_SUPERVISOR_ENV}=true if this run is supervised.`,
      );
      return;
    }

    this.startupCommit = await captureStartupCommit();
    if (!this.startupCommit) {
      logger.warn('[AutoRestartMergedCode] Could not capture startup commit — scheduler disabled');
      return;
    }

    const interval = intervalMs ?? resolveIntervalMs();
    logger.info(
      { startupCommit: this.startupCommit, intervalMs: interval },
      '[AutoRestartMergedCode] Starting scheduler',
    );
    this.isRunning = true;

    // First check immediately so a restart that already lags origin doesn't
    // wait a full interval to notice.
    this.runOnce().catch((error) => {
      logger.error({ err: error }, '[AutoRestartMergedCode] Initial check failed');
    });

    this.intervalId = setInterval(() => {
      this.runOnce().catch((error) => {
        logger.error({ err: error }, '[AutoRestartMergedCode] Scheduled check failed');
      });
    }, interval);
  }

  /**
   * Stop the periodic merged-code check.
   */
  stop(): void {
    if (!this.isRunning) {
      logger.debug('[AutoRestartMergedCode] Not running, ignoring stop request');
      return;
    }
    if (this.intervalId) {
      clearInterval(this.intervalId);
      this.intervalId = null;
    }
    this.isRunning = false;
    logger.info('[AutoRestartMergedCode] Stopped');
  }

  // Shared with the two restart paths in ./boundary.
  private readonly runState: SchedulerRunState = {
    lastBoundaryWaitReason: null,
    idlePollsWithBatchedMerge: 0,
  };

  /**
   * Check if the scheduler is currently running.
   *
   * @returns True if running / 実行中の場合true
   */
  getIsRunning(): boolean {
    return this.isRunning;
  }

  /**
   * The commit this process started on, which `deploy-now` compares against.
   *
   * Null outside the dev orchestrator, since `start()` is a no-op there and
   * never captures one — which is exactly what makes it a usable guard.
   *
   * @returns The startup commit, or null / 起動時のコミット（無ければ null）
   */
  getStartupCommit(): string | null {
    return this.startupCommit;
  }

  // Feeds the restart wait (restart-wait.ts); one call shape for both entry points.
  private noteAhead(aheadCount: number, changedPaths: readonly string[]): Promise<void> {
    return tickRestartWait({
      aheadCount,
      changedPaths,
      lastRestartAt: readLatestAutoRestartAt(),
      evaluate: () => this.evaluateBoundaryRestart(),
    });
  }

  private restartContext(): BoundaryRestartContext {
    return {
      startupCommit: this.startupCommit,
      getSnapshot: () => readRestartSnapshot(getAgentSystemSnapshot),
      state: this.runState,
      noteAhead: (aheadCount, changedPaths) => this.noteAhead(aheadCount, changedPaths),
    };
  }

  /**
   * One detection/decision/execution cycle. Public so tests can drive it
   * directly; the interval calls it on schedule.
   *
   * @returns True when a restart was triggered this cycle / 今回のサイクルで再起動を発火したか
   */
  async runOnce(): Promise<boolean> {
    return runPollerCycle({
      ...this.restartContext(),
      evaluateBoundary: () => this.evaluateBoundaryRestart(),
    });
  }

  // Serializes concurrent boundary evaluations (multiple theme ticks can hit
  // a task boundary at once) so two evaluations can never double-fire.
  private boundaryEvaluationInFlight = false;

  /**
   * Task-boundary restart evaluation. Called by the auto-run scheduler AFTER
   * a task finished and BEFORE the next one is selected (a natural 0-agent
   * quiescence point), and only after dev-restart-on-dry declined (the caller
   * returns on its true, so the two paths never double-fire in one tick).
   *
   * Activates ANY pending merge (machinery or batched) once every quiescence
   * gate passes: no executions, no queued work, no live aux CLI children, no
   * merge mid-processing, rate limit satisfied, and the UI quiet — a UI-active
   * boundary defers (bounded by RAPITAS_RESTART_MAX_DEFERRALS, then forced).
   * Reads the latest stamp of every automatic path (poller, deploy-now,
   * dev-restart-on-dry) so they share one floor, but uses its own interval env.
   *
   * @returns True when a restart was triggered (caller must stop its tick) / 再起動を発火したか
   */
  async evaluateBoundaryRestart(): Promise<boolean> {
    if (this.boundaryEvaluationInFlight) return false;
    this.boundaryEvaluationInFlight = true;
    try {
      return await runBoundaryRestart(this.restartContext());
    } finally {
      this.boundaryEvaluationInFlight = false;
    }
  }
}

// Singleton instance for global use
let globalScheduler: AutoRestartMergedCodeScheduler | null = null;

/**
 * Get the global auto-restart-merged-code scheduler instance.
 *
 * @returns Global scheduler instance / グローバルスケジューラインスタンス
 */
export function getAutoRestartMergedCodeScheduler(): AutoRestartMergedCodeScheduler {
  if (!globalScheduler) {
    globalScheduler = new AutoRestartMergedCodeScheduler();
  }
  return globalScheduler;
}

/**
 * Start the global auto-restart-merged-code scheduler.
 *
 * @param intervalMs - Optional check interval in milliseconds / オプションのチェック間隔（ミリ秒）
 */
export async function startAutoRestartMergedCodeScheduler(intervalMs?: number): Promise<void> {
  await getAutoRestartMergedCodeScheduler().start(intervalMs);
}

/**
 * Stop the global auto-restart-merged-code scheduler.
 */
export function stopAutoRestartMergedCodeScheduler(): void {
  getAutoRestartMergedCodeScheduler().stop();
}

export { decideAutoRestart } from './decision';
export type { AutoRestartDecisionInput, AutoRestartDecision } from './decision';
export { classifyMergeUrgency, decideBoundaryRestart } from './boundary-policy';
export type {
  BoundaryRestartInput,
  BoundaryRestartDecision,
  MergeUrgency,
  BoundaryRestartAction,
} from './boundary-policy';
export { readAutoRestartEnabled, writeAutoRestartEnabled } from './settings-store';
