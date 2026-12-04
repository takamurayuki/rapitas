/**
 * BoundaryRestart
 *
 * One task-boundary restart evaluation: collects the gate inputs, records why a
 * restart is held, and fires the shutdown sequence when every gate passes.
 * Not responsible for the pure decision (../boundary-policy.ts) nor for
 * serializing concurrent evaluations (../index.ts).
 */
import { createLogger } from '../../../../config/logger';
import { logCycleEvent } from '../../../observability/cycle-event-logger';
import { createNotification } from '../../../communication/notification-service';
import { scheduleShutdownSequence } from '../../../system/shutdown-sequence';
import { countLiveTrackedProcesses } from '../../../agents/agent-process-tracker';
import { AutoMergeWatcher } from '../../../workflow/auto-merge-watcher';
import {
  decideBoundaryRestart,
  isMergeHoldExpired,
  isSnapshotBusy,
  restartQueueDepth,
} from '../boundary-policy';
import {
  fetchAndCountAhead,
  isWorkingTreeClean,
  fastForwardToRemote,
  listChangedPaths,
} from '../git-io';
import {
  readAutoRestartEnabled,
  readLatestAutoRestartAt,
  writeLastRestartAt,
  readDeferCount,
  writeDeferCount,
} from '../settings-store';
import { getLastUiRequestAt } from '../ui-activity-tracker';
import { dependencyGate } from '../dependency-preflight';
import {
  resolveRestartMinIntervalMs,
  resolveRestartUiQuietMs,
  resolveRestartMaxDeferrals,
  resolveRestartMergeHoldMaxMs,
} from './restart-timing-config';
import {
  getMergeHeldMs,
  isUiDispatchReleased,
  isUiHoldOpen,
  noteRestartHold,
  sealUiRelease,
} from './restart-hold-state';
import type { SchedulerRunState, SystemSnapshot } from './boundary.types';

const logger = createLogger('auto-restart-merged-code-scheduler');

/** What one boundary evaluation needs from the scheduler. */
export interface BoundaryRestartContext {
  startupCommit: string | null;
  getSnapshot: () => Promise<SystemSnapshot>;
  state: SchedulerRunState;
  noteAhead: (aheadCount: number, changedPaths: readonly string[]) => Promise<void>;
}

/** Why the final re-check refuses the restart, or null when it may fire. */
function finalRecheckBlocker(recheck: SystemSnapshot): string | null {
  if (isSnapshotBusy(recheck)) {
    if (recheck.activeExecutionsDegraded) return 'snapshot-degraded';
    if (recheck.isShuttingDown) return 'already-shutting-down';
    if (recheck.activeExecutions > 0) return 'active-executions';
    if (recheck.runningExecutions > 0) return 'running-executions';
    return 'queue-not-empty';
  }
  if (countLiveTrackedProcesses('cli-agent') > 0) return 'aux-cli-children-alive';
  if (!AutoMergeWatcher.getInstance().isMerging()) return null;
  // Same ceiling as the decision, recomputed: a wait that ended meanwhile exempts nothing.
  const expired = isMergeHoldExpired({
    mergeHeldMs: getMergeHeldMs(Date.now()),
    mergeHoldMaxMs: resolveRestartMergeHoldMaxMs(),
  });
  return expired ? null : 'auto-merge-in-progress';
}

/**
 * Evaluate every boundary gate once and restart when all pass.
 *
 * @param context - Scheduler-owned inputs / スケジューラが持つ入力
 * @returns True when a restart was triggered / 再起動を発火したか
 */
export async function runBoundaryRestart(context: BoundaryRestartContext): Promise<boolean> {
  const { startupCommit, getSnapshot, state, noteAhead } = context;
  // Same cheap gates as the poller: toggle first (no git I/O while off),
  // and startupCommit doubles as the "scheduler actually started under
  // the dev orchestrator" guard (start() is a no-op outside TAURI_BUILD).
  if (!readAutoRestartEnabled()) return false;
  if (!startupCommit) return false;

  const branch = process.env.RAPITAS_PRIMARY_BRANCH || 'develop';
  const aheadCount = await fetchAndCountAhead(startupCommit, branch);
  if (aheadCount === null) return false;
  if (aheadCount <= 0) {
    await noteAhead(0, []);
    return false;
  }

  const snapshot = await getSnapshot();
  if (snapshot.activeExecutionsDegraded) return false;
  const lastRestartAt = readLatestAutoRestartAt();
  const lastUiAt = getLastUiRequestAt();
  const deferCount = readDeferCount();
  const now = Date.now();
  const decision = decideBoundaryRestart({
    aheadCount,
    isShuttingDown: snapshot.isShuttingDown,
    activeExecutions: snapshot.activeExecutions,
    runningExecutions: snapshot.runningExecutions,
    queueDepth: restartQueueDepth(snapshot),
    auxChildren: countLiveTrackedProcesses('cli-agent'),
    isMerging: AutoMergeWatcher.getInstance().isMerging(),
    msSinceLastRestart: lastRestartAt === 0 ? null : now - lastRestartAt,
    minRestartIntervalMs: resolveRestartMinIntervalMs(),
    msSinceLastUiActivity: lastUiAt === 0 ? null : now - lastUiAt,
    uiQuietMs: resolveRestartUiQuietMs(),
    deferCount,
    maxDeferrals: resolveRestartMaxDeferrals(),
    mergeHeldMs: getMergeHeldMs(now),
    mergeHoldMaxMs: resolveRestartMergeHoldMaxMs(),
    uiHoldOpen: isUiHoldOpen(now),
  });
  if (decision.action !== 'restart') noteRestartHold(decision.reason, now);

  if (decision.action === 'wait') {
    // Warn, not debug. Measured 2026-10-20: the idle escalation fired
    // four times, pulled, and then declined here every single time while
    // the log said nothing — the gate that was holding it could only be
    // guessed at from the outside. A system-busy wait does not raise the
    // deferral count either, so it can last long (only a merge hold has a
    // ceiling); the reason has to be readable.
    if (state.lastBoundaryWaitReason !== decision.reason) {
      state.lastBoundaryWaitReason = decision.reason;
      logCycleEvent('restart.waiting', { cause: decision.reason, aheadCount, deferCount });
      logger.info(
        {
          reason: decision.reason,
          aheadCount,
          auxChildren: countLiveTrackedProcesses('cli-agent'),
          deferCount,
          msSinceLastUiActivity: lastUiAt === 0 ? null : now - lastUiAt,
        },
        '[AutoRestartMergedCode] merged code is pulled but not activated — a gate is holding the restart',
      );
    } else {
      logger.debug(
        { reason: decision.reason, aheadCount },
        '[AutoRestartMergedCode] Boundary restart gated — retrying at a later boundary',
      );
    }
    return false;
  }
  if (decision.action === 'defer') {
    writeDeferCount(decision.nextDeferCount);
    // Once per reason change: without it the log cannot tell when the deferral began.
    if (state.lastBoundaryWaitReason !== decision.reason) {
      state.lastBoundaryWaitReason = decision.reason;
      logCycleEvent('restart.waiting', {
        cause: decision.reason,
        aheadCount,
        deferCount: decision.nextDeferCount,
        dispatchReleased: isUiDispatchReleased(now),
      });
    }
    logger.info(
      { deferCount: decision.nextDeferCount, aheadCount },
      '[AutoRestartMergedCode] UI active at task boundary — restart deferred',
    );
    return false;
  }

  // Sealed before the pull: work started on the UI release would be cut off by the shutdown.
  const releaseSeal = await sealUiRelease(Date.now());
  let fired = false;
  try {
    fired = await fireBoundaryRestart(context, startupCommit, branch, aheadCount, decision.reason);
    return fired;
  } finally {
    // A fired restart stays sealed until the process exits.
    if (!fired) releaseSeal();
  }
}

/** Clean-tree check → ff → notify → stamps → shutdown (exit 75). */
async function fireBoundaryRestart(
  { getSnapshot }: BoundaryRestartContext,
  startupCommit: string,
  branch: string,
  aheadCount: number,
  reason: string,
): Promise<boolean> {
  if (!(await isWorkingTreeClean())) {
    noteRestartHold('working-tree-dirty', Date.now());
    logger.warn('[AutoRestartMergedCode] Working tree dirty at boundary — restart skipped');
    return false;
  }
  if (await dependencyGate(await listChangedPaths(startupCommit, branch))) {
    noteRestartHold('dependency-blocked', Date.now());
    return false;
  }
  if (!(await fastForwardToRemote(branch))) {
    noteRestartHold('fast-forward-failed', Date.now());
    return false;
  }
  const blocker = finalRecheckBlocker(await getSnapshot());
  if (blocker) {
    noteRestartHold(blocker, Date.now());
    return false;
  }
  await createNotification({
    type: 'system',
    title: '自動再起動',
    message: `タスク境界で未活性コミット${aheadCount}件を活性化するため再起動します`,
  }).catch((err) => {
    logger.warn({ err }, '[AutoRestartMergedCode] Notification failed — restarting anyway');
  });
  writeLastRestartAt(Date.now());
  writeDeferCount(0);
  logger.warn(
    { aheadCount, branch, reason, startupCommit },
    '[AutoRestartMergedCode] Task-boundary restart to activate merged code',
  );
  scheduleShutdownSequence('[auto-restart-boundary]', 75);
  return true;
}
