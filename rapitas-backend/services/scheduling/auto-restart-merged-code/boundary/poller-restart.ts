/**
 * PollerRestart
 *
 * The periodic path: detect merged code, restart at once for loop-machinery
 * merges, and treat sustained idle as a boundary for batched ones. Not
 * responsible for the boundary evaluation itself (./boundary-restart.ts).
 */
import { createLogger } from '../../../../config/logger';
import { logCycleEvent } from '../../../observability/cycle-event-logger';
import { createNotification } from '../../../communication/notification-service';
import { scheduleShutdownSequence } from '../../../system/shutdown-sequence';
import { classifyMergeUrgency, isSnapshotBusy, restartQueueDepth } from '../boundary-policy';
import { decideAutoRestart } from '../decision';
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
} from '../settings-store';
import { dependencyGate } from '../dependency-preflight';
import {
  resolveIdleBoundaryPolls,
  resolvePollerMinRestartIntervalMs,
} from './restart-timing-config';
import { sealUiRelease } from './restart-hold-state';
import type { BoundaryRestartContext } from './boundary-restart';

const logger = createLogger('auto-restart-merged-code-scheduler');

/** The boundary context plus the way to ask for a boundary evaluation. */
export interface PollerContext extends BoundaryRestartContext {
  evaluateBoundary: () => Promise<boolean>;
}

/**
 * Decide what to do about a merge that classification sent to the boundary.
 *
 * Batching waits for a boundary that never arrives while auto-run is stopped
 * (measured 2026-10-20: four merges sat unactivated for a day), so sustained
 * idle becomes a boundary in its own right. This only decides when to ask; the
 * boundary evaluation keeps every one of its gates.
 */
async function considerIdleBoundary(
  context: PollerContext,
  aheadCount: number,
  changedFiles: number,
): Promise<boolean> {
  const { state } = context;
  const snapshot = await context.getSnapshot();
  const busy =
    snapshot.isShuttingDown ||
    snapshot.activeExecutions > 0 ||
    snapshot.runningExecutions > 0 ||
    restartQueueDepth(snapshot) > 0;
  if (busy) {
    state.idlePollsWithBatchedMerge = 0;
    return false;
  }

  state.idlePollsWithBatchedMerge += 1;
  const needed = resolveIdleBoundaryPolls();
  if (state.idlePollsWithBatchedMerge < needed) {
    // Cycle log, once per batch: a silent decline hid this for a day. Waiting is the design.
    if (state.idlePollsWithBatchedMerge === 1) {
      logCycleEvent('restart.waiting', { cause: 'task_boundary', aheadCount, changedFiles });
      logger.info(
        { aheadCount, changedFiles, needed },
        '[AutoRestartMergedCode] merged code is waiting for a task boundary; it will activate if the system stays idle',
      );
    }
    return false;
  }

  logger.info(
    { aheadCount, idlePolls: state.idlePollsWithBatchedMerge },
    '[AutoRestartMergedCode] system idle with merged code waiting — treating the idle as the boundary',
  );
  state.idlePollsWithBatchedMerge = 0;
  return context.evaluateBoundary();
}

/**
 * One detection/decision/execution cycle of the periodic poller.
 *
 * @param context - Scheduler-owned inputs / スケジューラが持つ入力
 * @returns True when a restart was triggered this cycle / 今回のサイクルで再起動を発火したか
 */
export async function runPollerCycle(context: PollerContext): Promise<boolean> {
  const { startupCommit, state } = context;
  // Cheapest gate first: skip all git I/O while the toggle is off.
  const settingEnabled = readAutoRestartEnabled();
  if (!settingEnabled) return false;
  if (!startupCommit) return false;

  const branch = process.env.RAPITAS_PRIMARY_BRANCH || 'develop';
  const aheadCount = await fetchAndCountAhead(startupCommit, branch);
  if (aheadCount === null) return false;
  if (aheadCount <= 0) return context.noteAhead(0, []).then(() => false);

  // Restart-timing governance: only merges touching the loop machinery
  // itself may restart from this poller. Everything else (UI-only, feature
  // work) is batched until the next task boundary (evaluateBoundaryRestart),
  // so per-merge restart churn — and each restart's aux-CLI orphaning
  // exposure — is bounded by task boundaries, not merge frequency.
  const changedPaths = await listChangedPaths(startupCommit, branch);
  await context.noteAhead(aheadCount, changedPaths);
  if (classifyMergeUrgency(changedPaths) !== 'immediate') {
    logger.debug(
      { aheadCount, changedFiles: changedPaths.length },
      '[AutoRestartMergedCode] Non-machinery merge — batched until next task boundary',
    );
    return considerIdleBoundary(context, aheadCount, changedPaths.length);
  }

  // A machinery merge fires now, so nothing is left waiting on idle.
  state.idlePollsWithBatchedMerge = 0;

  const snapshot = await context.getSnapshot();
  if (snapshot.activeExecutionsDegraded) return false;
  // NOTE: Both stamps — a dev-restart-on-dry restart also holds this path (task 1548).
  const lastRestartAt = readLatestAutoRestartAt();
  const decision = decideAutoRestart({
    aheadCount,
    activeExecutions: snapshot.activeExecutions,
    runningExecutions: snapshot.runningExecutions,
    queueDepth: restartQueueDepth(snapshot),
    isShuttingDown: snapshot.isShuttingDown,
    settingEnabled,
    msSinceLastRestart: lastRestartAt === 0 ? null : Date.now() - lastRestartAt,
    minRestartIntervalMs: resolvePollerMinRestartIntervalMs(),
  });
  if (!decision.shouldRestart) {
    logger.debug({ reason: decision.reason, aheadCount }, '[AutoRestartMergedCode] gated');
    return false;
  }

  // Same seal as the boundary path: nothing may start on a UI release from here on.
  const releaseSeal = await sealUiRelease(Date.now());
  let fired = false;
  try {
    fired = await firePollerRestart(context, startupCommit, branch, aheadCount, changedPaths);
    return fired;
  } finally {
    if (!fired) releaseSeal();
  }
}

/** Clean-tree check → ff → recheck → notify → shutdown (exit 75). */
async function firePollerRestart(
  context: PollerContext,
  startupCommit: string,
  branch: string,
  aheadCount: number,
  changedPaths: readonly string[],
): Promise<boolean> {
  // Never pull over uncommitted work (self-dev agents edit the primary checkout).
  if (!(await isWorkingTreeClean())) {
    logger.warn('[AutoRestartMergedCode] Working tree dirty — skipping pull/restart this tick');
    return false;
  }
  // #1403: a lockfile dev.js could not reinstall would strand the restart.
  if (await dependencyGate(changedPaths)) return false;

  // Without this pull, exit(75) relaunches on the SAME old commit: dev.js's
  // ensurePrimaryBranch never pulls, and PR merge skips primary-checkout sync.
  if (!(await fastForwardToRemote(branch))) {
    return false;
  }

  // Re-confirm idleness right before firing: an execution may have started
  // during fetch/pull. aheadCount stays non-zero next tick (startup-commit
  // base), so a skipped restart is retried, not lost.
  const recheck = await context.getSnapshot();
  if (isSnapshotBusy(recheck)) {
    logger.info(
      {
        isShuttingDown: recheck.isShuttingDown,
        activeExecutions: recheck.activeExecutions,
        runningExecutions: recheck.runningExecutions,
        queueDepth: restartQueueDepth(recheck),
      },
      '[AutoRestartMergedCode] Busy at final recheck — restart deferred to next tick',
    );
    return false;
  }

  await createNotification({
    type: 'system',
    title: '自動再起動',
    message: `未活性コミット${aheadCount}件を活性化するため再起動します`,
  }).catch((err) => {
    logger.warn({ err }, '[AutoRestartMergedCode] Notification failed — restarting anyway');
  });
  writeLastRestartAt(Date.now());
  // NOTE(#1565): info, not warn — this is the planned activation of merged
  // code at a quiet point, and the person is already told by the notification.
  logger.info(
    { aheadCount, branch, startupCommit },
    '[AutoRestartMergedCode] Restarting to activate merged code',
  );
  scheduleShutdownSequence('[auto-restart]', 75);
  return true;
}
